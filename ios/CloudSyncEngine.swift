import CloudKit
import Foundation

/// A row handed over by JS (`SyncRecord` in `src/types.ts`), kept until CKSyncEngine asks for it.
struct OutgoingRow: Sendable {
  let table: String
  let id: String
  let updatedAt: Int64
  let schemaVersion: Int64
  let payload: String
  var sys: String?
  /// The row's file name under `sync-files/`; nil for a row without one and for a tombstone.
  var file: String? = nil
  /// Set for every row of a table with a file column (`EngineRecord` in `src/types.ts`): only then are the
  /// record's `f` and `n` touched, so apps without files send exactly what they always did.
  var fileMaxBytes: Int64? = nil
}

/// Rows travel as one generic record type: a CloudKit production schema can only be deployed by hand, so it
/// must never change. Record name `<table>/<id>`, fields `t` table, `u` updated_at, `v` schema version, `p` payload,
/// and for a row with a file `f` (Asset) and `n` (String, the file's name): added in 0.5, deployed once per app that uses files.
enum RecordCoding {
  static let recordType = "Row"
  static let maxBatch = 400
  /// Kept well under CloudKit's 2 MB per request: payload and change tag lengths plus field names.
  static let maxBatchBytes = 1_500_000

  static func approximateSize(_ row: OutgoingRow) -> Int {
    row.payload.utf8.count + (row.sys?.utf8.count ?? 0) + row.table.utf8.count + row.id.utf8.count + 200
  }
  static let zoneID = CKRecordZone.ID(zoneName: "Sync", ownerName: CKCurrentUserDefaultName)

  static func recordID(table: String, id: String) -> CKRecord.ID {
    CKRecord.ID(recordName: "\(table)/\(id)", zoneID: zoneID)
  }

  /// A record to save, rebuilt on the last known server version's system fields (its change tag) when there is one.
  ///
  /// The record holds only the keys set here: system fields carry no values, and CKSyncEngine saves a record's
  /// changed keys, so a key left unset keeps the server's value. That is what protects a file this device does
  /// not have: `f` and `n` are set when the file is here, set to nil when the row names none, and otherwise left
  /// alone. `oversize` is called with the size of a file over the row's cap, which is not sent.
  static func record(_ row: OutgoingRow, oversize: (Int64) -> Void = { _ in }) -> CKRecord {
    let known = row.sys.flatMap(decodeSystemFields)
    let record = known ?? CKRecord(recordType: recordType, recordID: recordID(table: row.table, id: row.id))
    record["t"] = row.table as CKRecordValue
    record["u"] = NSNumber(value: row.updatedAt)
    record["v"] = NSNumber(value: row.schemaVersion)
    record["p"] = row.payload as CKRecordValue
    guard let maxBytes = row.fileMaxBytes else { return record }
    if let name = row.file {
      switch SyncFiles.outgoing(name, maxBytes: maxBytes) {
      case .ready(let url):
        record["f"] = CKAsset(fileURL: url)
        record["n"] = name as CKRecordValue
      case .missing:
        break
      case .tooBig(let size):
        oversize(size)
      }
    } else if known != nil {
      // A record saved as new has nothing to clear.
      record["f"] = nil
      record["n"] = nil
    }
    return record
  }

  /// A fetched or server record as a JS `SyncRecord`; nil for anything that is not one of ours.
  static func syncRecord(_ record: CKRecord) -> [String: Any]? {
    guard record.recordType == recordType,
      let table = record["t"] as? String,
      let payload = record["p"] as? String,
      let updatedAt = (record["u"] as? NSNumber)?.int64Value
    else { return nil }
    let prefix = "\(table)/"
    let name = record.recordID.recordName
    guard name.hasPrefix(prefix) else { return nil }
    var result: [String: Any] = [
      "table": table,
      "id": String(name.dropFirst(prefix.count)),
      "updatedAt": Double(updatedAt),
      "schemaVersion": (record["v"] as? NSNumber)?.intValue ?? 0,
      "payload": payload,
      "sys": encodeSystemFields(record),
    ]
    if let file = record["n"] as? String, SyncFiles.isValid(file) { result["file"] = file }
    return result
  }

  /// A record from the cloud (fetched, or the server's side of a conflict): its file is put in place first, so
  /// it is there when JS applies the row.
  static func incoming(_ record: CKRecord) -> [String: Any]? {
    guard let result = syncRecord(record) else { return nil }
    SyncFiles.store(from: record)
    return result
  }

  static func encodeSystemFields(_ record: CKRecord) -> String {
    let coder = NSKeyedArchiver(requiringSecureCoding: true)
    record.encodeSystemFields(with: coder)
    coder.finishEncoding()
    return coder.encodedData.base64EncodedString()
  }

  static func decodeSystemFields(_ base64: String) -> CKRecord? {
    guard let data = Data(base64Encoded: base64),
      let coder = try? NSKeyedUnarchiver(forReadingFrom: data)
    else { return nil }
    coder.requiresSecureCoding = true
    defer { coder.finishDecoding() }
    guard let record = CKRecord(coder: coder), record.recordID.zoneID == zoneID else { return nil }
    return record
  }
}

/// Owns one CKSyncEngine on the private database. The engine schedules fetches and sends, keeps change
/// tokens, retries transient errors and listens for pushes; this forwards its events to JS (`EngineEvent`
/// in `src/types.ts`) and builds outgoing records from the rows JS handed over, so it never waits on JS.
/// JS persists the engine state it receives with `stateUpdate` and hands it back to `start`.
final class CloudSyncEngineHost: CKSyncEngineDelegate, @unchecked Sendable {
  private let database: CKDatabase
  private let emit: @Sendable ([String: Any]) -> Void
  private let lock = NSLock()
  private var outgoing: [CKRecord.ID: OutgoingRow] = [:]
  private var engine: CKSyncEngine?
  /// Records per send (CloudKit's ceiling is 400 per operation); halved when CloudKit answers limitExceeded.
  private var batchLimit = RecordCoding.maxBatch
  /// Between willSendChanges and didSendChanges.
  private var sending = false
  /// A send pass saved or settled something: if changes are still pending when it ends, send again.
  private var progressed = false
  /// The longest "retry after" CloudKit gave in this send pass (Service Unavailable, Request Rate Limited).
  private var retryAfter: TimeInterval?
  /// Passes in a row that ended with changes pending and nothing sent: the backoff before the next one.
  private var failedPasses = 0
  /// A send scheduled for later is waiting; bumping `retryGeneration` calls it off.
  private var retryWaiting = false
  private var retryGeneration = 0

  init(database: CKDatabase, emit: @escaping @Sendable ([String: Any]) -> Void) {
    self.database = database
    self.emit = emit
  }

  /// `state` is base64 of the JSON-encoded `CKSyncEngine.State.Serialization`; nil starts from scratch.
  func start(state: String?, pending: [OutgoingRow]) throws {
    let serialization = try state.flatMap { Data(base64Encoded: $0) }.map {
      try JSONDecoder().decode(CKSyncEngine.State.Serialization.self, from: $0)
    }
    keep(pending)
    let engine = CKSyncEngine(CKSyncEngine.Configuration(database: database, stateSerialization: serialization, delegate: self))
    if serialization == nil {
      engine.state.add(pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: RecordCoding.zoneID))])
    }
    engine.state.add(pendingRecordZoneChanges: pending.map { .saveRecord(RecordCoding.recordID(table: $0.table, id: $0.id)) })
    lock.withLock { self.engine = engine }
  }

  func enqueue(_ rows: [OutgoingRow]) {
    keep(rows)
    guard let engine = currentEngine() else { return }
    engine.state.add(pendingRecordZoneChanges: rows.map { .saveRecord(RecordCoding.recordID(table: $0.table, id: $0.id)) })
    // After a send pass that ended on failed records the engine can leave new pending changes alone until the
    // next foreground (it logs `scheduleSync: 0` and sends nothing), so ask for a send unless one is running
    // (it picks these up itself) or one is already waiting out CloudKit's retry-after.
    if !lock.withLock({ sending || retryWaiting }) { sendAgain(engine, after: 0) }
  }

  /// Sends the pending changes, now or after `delay`. Never awaited inside a delegate call: the engine runs one
  /// sync at a time and would wait on its own event. A later call replaces a send still waiting.
  private func sendAgain(_ engine: CKSyncEngine, after delay: TimeInterval) {
    let generation = lock.withLock {
      retryGeneration += 1
      retryWaiting = delay > 0
      return retryGeneration
    }
    Task.detached { [weak self] in
      if delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
      guard let self else { return }
      let current = self.lock.withLock {
        guard self.retryGeneration == generation else { return false }
        self.retryWaiting = false
        return self.engine === engine
      }
      guard current else { return }
      try? await engine.sendChanges()
    }
  }

  func sync() async throws {
    guard let engine = currentEngine() else { return }
    try await engine.fetchChanges()
    try await engine.sendChanges()
  }

  func stop() async {
    let engine = lock.withLock {
      let engine = self.engine
      self.engine = nil
      outgoing = [:]
      sending = false
      retryWaiting = false
      retryGeneration += 1
      failedPasses = 0
      return engine
    }
    await engine?.cancelOperations()
  }

  // MARK: - Outgoing rows

  private func currentEngine() -> CKSyncEngine? {
    lock.withLock { engine }
  }

  private func keep(_ rows: [OutgoingRow]) {
    lock.withLock {
      for row in rows { outgoing[RecordCoding.recordID(table: row.table, id: row.id)] = row }
    }
  }

  private func row(_ recordID: CKRecord.ID) -> OutgoingRow? {
    lock.withLock { outgoing[recordID] }
  }

  /// Forgets a handed-over row once JS has its fate; a newer version handed over meanwhile is kept.
  private func drop(_ recordID: CKRecord.ID, updatedAt: Int64? = nil) {
    lock.withLock {
      if updatedAt == nil || outgoing[recordID]?.updatedAt == updatedAt { outgoing[recordID] = nil }
    }
  }

  private func forgetSystemFields() {
    lock.withLock {
      for key in outgoing.keys { outgoing[key]?.sys = nil }
    }
  }

  // MARK: - CKSyncEngineDelegate

  func nextRecordZoneChangeBatch(
    _ context: CKSyncEngine.SendChangesContext, syncEngine: CKSyncEngine
  ) async -> CKSyncEngine.RecordZoneChangeBatch? {
    // Built here rather than with `RecordZoneChangeBatch(pendingChanges:)`, which stops at 250 records:
    // each batch is one CKModifyRecordsOperation of about 1.5 s whatever its size, so fuller batches send faster.
    let scope = context.options.scope
    let limit = lock.withLock { batchLimit }
    var records: [CKRecord] = []
    var bytes = 0
    var gone: [CKSyncEngine.PendingRecordZoneChange] = []
    for change in syncEngine.state.pendingRecordZoneChanges where scope.contains(change) {
      guard case .saveRecord(let recordID) = change else { continue }
      guard let row = row(recordID) else {
        // Pending from a persisted state but no longer dirty in JS (or JS will hand it over again).
        gone.append(change)
        continue
      }
      let size = RecordCoding.approximateSize(row)
      if !records.isEmpty && (records.count >= limit || bytes + size > RecordCoding.maxBatchBytes) { break }
      let file = row.file ?? ""
      let cap = row.fileMaxBytes ?? 0
      records.append(RecordCoding.record(row) { size in
        self.emit([
          "type": "error", "reason": "file", "table": row.table, "id": row.id,
          "message": "cloud-sync: \(row.table) file \(file) is \(size) bytes, over the \(cap) byte limit; it was not uploaded",
        ])
      })
      bytes += size
    }
    if !gone.isEmpty { syncEngine.state.remove(pendingRecordZoneChanges: gone) }
    return records.isEmpty ? nil : CKSyncEngine.RecordZoneChangeBatch(recordsToSave: records, recordIDsToDelete: [])
  }

  func handleEvent(_ event: CKSyncEngine.Event, syncEngine: CKSyncEngine) async {
    switch event {
    case .stateUpdate(let update):
      guard let data = try? JSONEncoder().encode(update.stateSerialization) else { return }
      emit(["type": "stateUpdate", "state": data.base64EncodedString()])

    case .accountChange:
      emit(["type": "accountChange"])

    case .fetchedDatabaseChanges(let changes):
      // The zone was deleted (Settings > iCloud > delete app data, a purge, an encrypted data reset):
      // recreate it here; JS forgets its change tags and hands every row over again.
      if changes.deletions.contains(where: { $0.zoneID == RecordCoding.zoneID }) {
        forgetSystemFields()
        syncEngine.state.add(pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: RecordCoding.zoneID))])
        emit(["type": "zoneDeleted"])
      }

    case .fetchedRecordZoneChanges(let changes):
      // Deletions are ignored: rows are never deleted, only tombstoned.
      let records = changes.modifications.compactMap { RecordCoding.incoming($0.record) }
      if !records.isEmpty { emit(["type": "fetched", "records": records]) }

    case .sentDatabaseChanges(let sent):
      for failed in sent.failedZoneSaves {
        switch failed.error.code {
        case .quotaExceeded:
          emit(["type": "error", "reason": "quota"])
        case .networkFailure, .networkUnavailable, .zoneBusy, .serviceUnavailable, .requestRateLimited,
          .notAuthenticated, .operationCancelled:
          syncEngine.state.add(pendingDatabaseChanges: [.saveZone(failed.zone)])
        default:
          emit(["type": "error", "reason": "other", "message": failed.error.localizedDescription])
        }
      }

    case .sentRecordZoneChanges(let sent):
      handleSent(sent, syncEngine: syncEngine)

    case .willFetchChanges:
      emit(["type": "willSync"])

    case .willSendChanges:
      lock.withLock {
        sending = true
        progressed = false
        retryAfter = nil
      }
      emit(["type": "willSync"])

    case .didFetchChanges:
      // `fetched` ends a new install's first download (JS: `endFresh`).
      emit(["type": "didSync", "fetched": true, "pending": syncEngine.state.pendingRecordZoneChanges.count])

    case .didSendChanges:
      // A batch with failed records (Server Record Changed, a throttle) ends the engine's pass with the rest still
      // pending, and the engine may schedule nothing until the next foreground. So the host keeps sending: at once
      // after a pass that got somewhere, after CloudKit's retry-after when it gave one, else after a backoff.
      let pending = syncEngine.state.pendingRecordZoneChanges.count
      let delay: TimeInterval? = lock.withLock {
        sending = false
        guard pending > 0 else {
          failedPasses = 0
          return nil
        }
        if let retryAfter { return retryAfter }
        if progressed {
          failedPasses = 0
          return 0
        }
        failedPasses += 1
        return min(300, 5 * pow(2, Double(failedPasses - 1)))
      }
      if let delay { sendAgain(syncEngine, after: delay) }
      emit(["type": "didSync", "pending": pending])

    default:
      break
    }
  }

  private func handleSent(_ sent: CKSyncEngine.Event.SentRecordZoneChanges, syncEngine: CKSyncEngine) {
    var results: [[String: Any]] = []
    var again: [CKSyncEngine.PendingRecordZoneChange] = []
    var zoneMissing = false
    var tooBig = false
    var retry: TimeInterval?

    for saved in sent.savedRecords {
      guard let record = RecordCoding.syncRecord(saved), let updatedAt = (saved["u"] as? NSNumber)?.int64Value else { continue }
      drop(saved.recordID, updatedAt: updatedAt)
      lock.withLock { progressed = true }
      results.append([
        "table": record["table"]!, "id": record["id"]!, "result": "saved",
        "sys": record["sys"]!, "updatedAt": record["updatedAt"]!,
      ])
    }

    for failed in sent.failedRecordSaves {
      let recordID = failed.record.recordID
      guard let table = failed.record["t"] as? String else { continue }
      let id = String(recordID.recordName.dropFirst(table.count + 1))
      let error = failed.error
      switch error.code {
      case .serverRecordChanged:
        // JS runs `decide` against the server's version and hands the row over again if it still wins.
        if let server = error.serverRecord.flatMap(RecordCoding.incoming) {
          drop(recordID)
          lock.withLock { progressed = true }
          results.append(["table": table, "id": id, "result": "conflict", "server": server])
        } else {
          again.append(.saveRecord(recordID))
        }
      case .zoneNotFound, .userDeletedZone:
        zoneMissing = true
        again.append(.saveRecord(recordID))
      case .unknownItem:
        // The server lost the record its change tag points at: save it as new.
        lock.withLock { outgoing[recordID]?.sys = nil }
        again.append(.saveRecord(recordID))
      case .quotaExceeded:
        drop(recordID)
        results.append(["table": table, "id": id, "result": "failed", "reason": "quota"])
      case .limitExceeded:
        tooBig = true
        again.append(.saveRecord(recordID))
      case .networkFailure, .networkUnavailable, .zoneBusy, .serviceUnavailable, .requestRateLimited,
        .notAuthenticated, .operationCancelled, .batchRequestFailed:
        // Pending again; `didSendChanges` schedules the next send, after CloudKit's retry-after if it gave one.
        if let seconds = error.retryAfterSeconds { retry = max(retry ?? 0, seconds) }
        again.append(.saveRecord(recordID))
      default:
        drop(recordID)
        results.append(["table": table, "id": id, "result": "failed", "reason": "other", "message": error.localizedDescription])
      }
    }

    if let retry {
      lock.withLock { retryAfter = max(retryAfter ?? 0, retry) }
    }
    if tooBig {
      // The request was too big for CloudKit: smaller batches from now on, and another pass to send them.
      lock.withLock {
        batchLimit = max(1, batchLimit / 2)
        progressed = true
      }
    }
    if zoneMissing {
      syncEngine.state.add(pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: RecordCoding.zoneID))])
    }
    if !again.isEmpty { syncEngine.state.add(pendingRecordZoneChanges: again) }
    if !results.isEmpty { emit(["type": "sent", "results": results]) }
  }
}
