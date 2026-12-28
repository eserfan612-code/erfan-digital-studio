CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('customer', 'admin')),
  sender_name TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket_created
  ON ticket_messages(ticket_id, created_at);

INSERT INTO ticket_messages (id, ticket_id, sender_type, sender_name, message, created_at)
SELECT lower(hex(randomblob(16))), tickets.id, 'customer', users.name, tickets.message, tickets.created_at
FROM tickets
JOIN users ON users.id = tickets.user_id
WHERE NOT EXISTS (
  SELECT 1 FROM ticket_messages WHERE ticket_messages.ticket_id = tickets.id
);
