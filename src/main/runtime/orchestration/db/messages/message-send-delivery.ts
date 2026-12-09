// Explicit `--delivery queue` on a message. Absent means steer, the default.
import type { OrchestrationDb } from '../orchestration-db'

export const MESSAGE_SEND_DELIVERY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS message_send_delivery (
  message_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode = 'queue')
);
CREATE TRIGGER IF NOT EXISTS trg_message_send_delivery_delete
AFTER DELETE ON messages
BEGIN
  DELETE FROM message_send_delivery WHERE message_id = OLD.id;
END;
`

export function recordQueuedSendDelivery(db: OrchestrationDb, messageId: string): void {
  db.db
    .prepare(`INSERT OR IGNORE INTO message_send_delivery (message_id, mode) VALUES (?, 'queue')`)
    .run(messageId)
}

/** True when any of these messages asked to wait until the running turn ends. */
export function messagesHoldUntilTurn(db: OrchestrationDb, messageIds: readonly string[]): boolean {
  if (messageIds.length === 0) {
    return false
  }
  const placeholders = messageIds.map(() => '?').join(', ')
  return (
    db.db
      .prepare(
        `SELECT 1 FROM message_send_delivery WHERE mode = 'queue' AND message_id IN (${placeholders}) LIMIT 1`
      )
      .get(...messageIds) !== undefined
  )
}
