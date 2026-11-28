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
}

/// Rows travel as one generic record type: a CloudKit production schema can only be deployed by hand, so it
/// must never change. Record name `<table>/<id>`, fields `t` table, `u` updated_at, `v` schema version, `p` payload.
enum RecordCoding {
  static let recordType = "Row"
  static let maxBatch = 400
  /// Kept well under CloudKit's 2 MB per request: payload and change tag lengths plus field names.
  static let maxBatchBytes = 1_500_000
  /// A first sync with more rows pending than this uploads them in parallel, outside CKSyncEngine, which sends one
  /// operation at a time (6,250 rows took 34.8 s that way, gym-notebook-139).
  static let bulkThreshold = 2_000
  /// Operations in flight during the parallel upload. Kept low: CloudKit throttles heavy writers for minutes.
  static let bulkConcurrency = 4

  static func approximateSize(_ row: OutgoingRow) -> Int {
    row.payload.utf8.count + (row.sys?.utf8.count ?? 0) + row.table.utf8.count + row.id.utf8.count + 200
  }
  static let zoneID = CKRecordZone.ID(zoneName: "Sync", ownerName: CKCurrentUserDefaultName)

  static func recordID(table: String, id: String) -> CKRecord.ID {
    CKRecord.ID(recordName: "\(table)/\(id)", zoneID: zoneID)
  }

  /// A record to save, rebuilt on the last known server version's system fields (its change tag) when there is one.
  static func record(_ row: OutgoingRow) -> CKRecord {
    let record = row.sys.flatMap(decodeSystemFields)
      ?? CKRecord(recordType: recordType, recordID: recordID(table: row.table, id: row.id))
    record["t"] = row.table as CKRecordValue
    record["u"] = NSNumber(value: row.updatedAt)
    record["v"] = NSNumber(value: row.schemaVersion)
    record["p"] = row.payload as CKRecordValue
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
    return [
      "table": table,
      "id": String(name.dropFirst(prefix.count)),
      "updatedAt": Double(updatedAt),
      "schemaVersion": (record["v"] as? NSNumber)?.intValue ?? 0,
      "payload": payload,
      "sys": encodeSystemFields(record),
    ]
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
/// A large first sync is uploaded by the host itself, several operations at once (`runBulk`), through the same
/// `sent` event; whatever it does not settle goes back to the engine.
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
  /// Rows the parallel first upload owns: kept out of the engine's pending changes until it ends.
  private var bulk: Set<CKRecord.ID> = []
  private var bulkTask: Task<Void, Never>?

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
    let ids = pending.map { RecordCoding.recordID(table: $0.table, id: $0.id) }
    guard serialization == nil && ids.count > RecordCoding.bulkThreshold else {
      engine.state.add(pendingRecordZoneChanges: ids.map { .saveRecord($0) })
      lock.withLock { self.engine = engine }
      return
    }
    lock.withLock {
      self.engine = engine
      bulk = Set(ids)
      bulkTask = Task.detached { [weak self] in await self?.runBulk(engine, ids: ids) }
    }
  }

  func enqueue(_ rows: [OutgoingRow]) {
    keep(rows)
    guard let engine = currentEngine() else { return }
    // A row the parallel upload owns stays with it; one it has not settled goes to the engine when it ends.
    let ids = lock.withLock {
      rows.map { RecordCoding.recordID(table: $0.table, id: $0.id) }.filter { !bulk.contains($0) }
    }
    guard !ids.isEmpty else { return }
    engine.state.add(pendingRecordZoneChanges: ids.map { .saveRecord($0) })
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
    let (engine, bulkTask) = lock.withLock {
      let engine = self.engine
      let bulkTask = self.bulkTask
      self.engine = nil
      self.bulkTask = nil
      bulk = []
      outgoing = [:]
      sending = false
      retryWaiting = false
      retryGeneration += 1
      failedPasses = 0
      return (engine, bulkTask)
    }
    bulkTask?.cancel()
    await engine?.cancelOperations()
  }

  // MARK: - Parallel first upload

  /// Saves the zone, then the rows in `ids` in batches built like the engine's, `bulkConcurrency` operations at a
  /// time, each settled through `settle` and the same `sent` event. A failed operation (a throttle), or a record the
  /// engine must retry, ends it early; operations in flight finish. Every row it did not settle goes to the engine.
  private func runBulk(_ engine: CKSyncEngine, ids: [CKRecord.ID]) async {
    let started = Date()
    var retry: TimeInterval?
    var operations = 0
    do {
      _ = try await database.modifyRecordZones(saving: [CKRecordZone(zoneID: RecordCoding.zoneID)], deleting: [])
      var next = 0
      var aborted = false
      // The next batch of rows still held, under the batch's record and byte limits.
      func batch() -> [CKRecord] {
        let limit = lock.withLock { batchLimit }
        var records: [CKRecord] = []
        var bytes = 0
        while next < ids.count {
          guard let row = row(ids[next]) else {
            next += 1
            continue
          }
          let size = RecordCoding.approximateSize(row)
          if !records.isEmpty && (records.count >= limit || bytes + size > RecordCoding.maxBatchBytes) { break }
          records.append(RecordCoding.record(row))
          bytes += size
          next += 1
        }
        return records
      }
      let database = self.database
      await withTaskGroup(of: BulkResult.self) { group in
        func launch() -> Bool {
          guard !aborted, !Task.isCancelled else { return false }
          let records = batch()
          guard !records.isEmpty else { return false }
          operations += 1
          group.addTask {
            do {
              let (results, _) = try await database.modifyRecords(
                saving: records, deleting: [], savePolicy: .ifServerRecordUnchanged, atomically: false)
              return .done(records, results)
            } catch {
              return .failed(error)
            }
          }
          return true
        }
        for _ in 0..<RecordCoding.bulkConcurrency {
          if !launch() { break }
        }
        while let result = await group.next() {
          guard !Task.isCancelled, currentEngine() === engine else {
            aborted = true
            continue
          }
          switch result {
          case .failed(let error):
            // The whole operation failed: its rows stay held and go to the engine, after the retry-after if any.
            if let seconds = (error as? CKError)?.retryAfterSeconds { retry = max(retry ?? 0, seconds) }
            aborted = true
          case .done(let records, let results):
            let byID = Dictionary(records.map { ($0.recordID, $0) }, uniquingKeysWith: { first, _ in first })
            var saved: [CKRecord] = []
            var failed: [(record: CKRecord, error: CKError)] = []
            for (recordID, outcome) in results {
              switch outcome {
              case .success(let record): saved.append(record)
              case .failure(let error):
                guard let record = byID[recordID] else { continue }
                failed.append((record, error as? CKError ?? CKError(.internalError)))
              }
            }
            let settled = settle(saved: saved, failed: failed)
            if let seconds = settled.retry { retry = max(retry ?? 0, seconds) }
            if !settled.again.isEmpty || settled.zoneMissing { aborted = true }
          }
          _ = launch()
        }
      }
    } catch {
      retry = (error as? CKError)?.retryAfterSeconds
    }

    let left: [CKRecord.ID]? = lock.withLock {
      guard self.engine === engine else { return nil }
      let left = bulk.filter { outgoing[$0] != nil }
      bulk = []
      bulkTask = nil
      return Array(left)
    }
    guard let left else { return }
    NSLog(
      "expo-cloud-sync: parallel first upload of %d rows, %d operations, %.1f s; %d left for the engine",
      ids.count, operations, Date().timeIntervalSince(started), left.count)
    if !left.isEmpty {
      engine.state.add(pendingRecordZoneChanges: left.map { .saveRecord($0) })
      sendAgain(engine, after: retry ?? 0)
    }
    emit(["type": "didSync", "pending": engine.state.pendingRecordZoneChanges.count])
  }

  private enum BulkResult: Sendable {
    case done([CKRecord], [CKRecord.ID: Result<CKRecord, Error>])
    case failed(Error)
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
      records.append(RecordCoding.record(row))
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
      let records = changes.modifications.compactMap { RecordCoding.syncRecord($0.record) }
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
      let settled = settle(saved: sent.savedRecords, failed: sent.failedRecordSaves.map { ($0.record, $0.error) })
      if let retry = settled.retry {
        lock.withLock { retryAfter = max(retryAfter ?? 0, retry) }
      }
      if settled.zoneMissing {
        syncEngine.state.add(pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: RecordCoding.zoneID))])
      }
      if !settled.again.isEmpty { syncEngine.state.add(pendingRecordZoneChanges: settled.again.map { .saveRecord($0) }) }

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

  /// Reports saved and failed records to JS (`sent`) and returns what must be sent again: records to retry, whether
  /// the zone must be saved first, and CloudKit's retry-after. Shared by the engine and the parallel first upload.
  private func settle(
    saved savedRecords: [CKRecord], failed failedRecords: [(record: CKRecord, error: CKError)]
  ) -> (again: [CKRecord.ID], zoneMissing: Bool, retry: TimeInterval?) {
    var results: [[String: Any]] = []
    var again: [CKRecord.ID] = []
    var zoneMissing = false
    var tooBig = false
    var retry: TimeInterval?

    for saved in savedRecords {
      guard let record = RecordCoding.syncRecord(saved), let updatedAt = (saved["u"] as? NSNumber)?.int64Value else { continue }
      drop(saved.recordID, updatedAt: updatedAt)
      lock.withLock { progressed = true }
      results.append([
        "table": record["table"]!, "id": record["id"]!, "result": "saved",
        "sys": record["sys"]!, "updatedAt": record["updatedAt"]!,
      ])
    }

    for failed in failedRecords {
      let recordID = failed.record.recordID
      guard let table = failed.record["t"] as? String else { continue }
      let id = String(recordID.recordName.dropFirst(table.count + 1))
      let error = failed.error
      switch error.code {
      case .serverRecordChanged:
        // JS runs `decide` against the server's version and hands the row over again if it still wins.
        if let server = error.serverRecord.flatMap(RecordCoding.syncRecord) {
          drop(recordID)
          lock.withLock { progressed = true }
          results.append(["table": table, "id": id, "result": "conflict", "server": server])
        } else {
          again.append(recordID)
        }
      case .zoneNotFound, .userDeletedZone:
        zoneMissing = true
        again.append(recordID)
      case .unknownItem:
        // The server lost the record its change tag points at: save it as new.
        lock.withLock { outgoing[recordID]?.sys = nil }
        again.append(recordID)
      case .quotaExceeded:
        drop(recordID)
        results.append(["table": table, "id": id, "result": "failed", "reason": "quota"])
      case .limitExceeded:
        tooBig = true
        again.append(recordID)
      case .networkFailure, .networkUnavailable, .zoneBusy, .serviceUnavailable, .requestRateLimited,
        .notAuthenticated, .operationCancelled, .batchRequestFailed:
        // Pending again; `didSendChanges` schedules the next send, after CloudKit's retry-after if it gave one.
        if let seconds = error.retryAfterSeconds { retry = max(retry ?? 0, seconds) }
        again.append(recordID)
      default:
        drop(recordID)
        results.append(["table": table, "id": id, "result": "failed", "reason": "other", "message": error.localizedDescription])
      }
    }

    if tooBig {
      // The request was too big for CloudKit: smaller batches from now on, and another pass to send them.
      lock.withLock {
        batchLimit = max(1, batchLimit / 2)
        progressed = true
      }
    }
    if !results.isEmpty { emit(["type": "sent", "results": results]) }
    return (again, zoneMissing, retry)
  }
}
