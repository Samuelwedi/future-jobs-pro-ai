-- Manual, default-off preview. Apply only after 20261111_private_chat_views.
-- Separate from recipient-private read state: no timestamp, backfill or trigger.
CREATE TABLE IF NOT EXISTS chat_direct_delivery_receipts (
  sender_membership_id uuid NOT NULL REFERENCES chat_room_members(membership_instance_id) ON DELETE CASCADE,
  recipient_membership_id uuid NOT NULL REFERENCES chat_room_members(membership_instance_id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  delivery_version uuid NOT NULL,
  PRIMARY KEY (sender_membership_id,recipient_membership_id,message_id),
  CHECK (sender_membership_id <> recipient_membership_id)
);
CREATE INDEX IF NOT EXISTS chat_direct_delivery_recipient_idx ON chat_direct_delivery_receipts(recipient_membership_id);
CREATE INDEX IF NOT EXISTS chat_direct_delivery_message_idx ON chat_direct_delivery_receipts(message_id);
