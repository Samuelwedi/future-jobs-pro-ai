-- Manual preview migration after 20261111_private_chat_views and 20261111_chat_text_requests.
-- No history backfill. These receipts are not the recipient's private views.
CREATE TABLE IF NOT EXISTS chat_direct_viewed_grants (
  recipient_membership_id uuid PRIMARY KEY REFERENCES chat_room_members(membership_instance_id) ON DELETE CASCADE,
  sender_membership_id uuid NOT NULL REFERENCES chat_room_members(membership_instance_id) ON DELETE CASCADE,
  grant_id uuid NOT NULL,
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (recipient_membership_id, sender_membership_id, grant_id),
  CHECK (recipient_membership_id <> sender_membership_id)
);
CREATE INDEX IF NOT EXISTS chat_direct_viewed_grants_sender_idx
  ON chat_direct_viewed_grants (sender_membership_id);

CREATE TABLE IF NOT EXISTS chat_direct_viewed_receipts (
  recipient_membership_id uuid NOT NULL,
  sender_membership_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  message_id uuid NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  viewed_version uuid NOT NULL,
  PRIMARY KEY (recipient_membership_id, sender_membership_id, grant_id, message_id),
  FOREIGN KEY (recipient_membership_id, sender_membership_id, grant_id)
    REFERENCES chat_direct_viewed_grants (recipient_membership_id, sender_membership_id, grant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS chat_direct_viewed_receipts_message_idx
  ON chat_direct_viewed_receipts (message_id);

-- Bound the original keyed Save lookup by exact message and room scope.
CREATE INDEX IF NOT EXISTS chat_text_requests_shared_viewed_origin_idx
  ON chat_text_requests (original_message_id, room_id, company_id, actor_id, created_at);
