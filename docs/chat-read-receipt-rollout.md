# Direct-chat read receipts: rollout and pause

Keep this preview off until the web and native flows, isolated service and
database, and exact signed builds pass two-account acceptance. This applies to
ordinary one-to-one text only. Neither Delivered nor a viewer's private unread
counter is a shared read receipt.

| Backend configuration | User-visible behavior |
| --- | --- |
| `CHAT_DIRECT_VIEWED_PREVIEW` unset or not `true` | Hard off. No Viewed routes or settings, and history does not consult the preview tables. |
| `CHAT_DIRECT_VIEWED_PREVIEW=true` and `CHAT_DIRECT_VIEWED_PAUSED=true` | Operational pause. No new opt-ins, Viewed eligibility checks, acknowledgements, or sender lookups. Users can still check their own settings and withdraw an existing opt-in. |
| `CHAT_DIRECT_VIEWED_PREVIEW=true` and pause unset or not `true` | Preview active, provided the exact schema and compatible clients are ready. Sharing still requires affirmative consent in each chat. |

Use **operational pause** for a planned interruption. Apply consistent settings
to every serving backend and confirm that no previous instances can still serve
Viewed before declaring a pause. An emergency hard-off or an older rollback
artifact can hide settings too; restore revoke-only pause with the compatible
artifact before considering resumption. Do not drop tables or treat hiding the
feature as erasure. Restarting without pause restores unrevoked consent and
previous receipt evidence; it does not restore a grant withdrawn during pause.

On the isolated test stack, with two synthetic accounts:

1. Turn on consent, send one eligible text, and verify only its sender's positive
   Viewed status. Also verify Delivered and the viewer's private unread records.
2. Pause. Verify histories no longer advertise sharing, open the recipient's
   settings, confirm opt-in is blocked, and revoke the exact grant. Verify cached
   sender status is retired, while ordinary chat, Delivered and private unread
   behavior still work.
3. Resume. Verify the opt-in is still off and the previously shared receipt does
   not reappear. Try the old grant and verify the server rejects it. A new opt-in
   must not grant eligibility to text sent before that new opt-in.

This runbook is not authorization to migrate, deploy, or change live settings.

### Native recipient preflight (private testing only)

Mobile recording uses the current, ordinary direct-chat history, the owner's verified active grant and fresh native geometry for the exact incoming text version. It does not derive shared receipts from FlatList viewability keys, merely fetching the chat, delivery labels or private unread counts. A fully clipped row must remain eligible for a continuous measured second plus measurement margin. Settings, chooser and attachment viewer coverage, text input/keyboard, app deactivation, Android window blur, navigation or stale measurements interrupt collection. The separate prospective eligibility response must confirm each exact candidate before the app attempts to record a shared receipt.

Before enabling it in any shared environment, use a signed private Android and iPhone build and two synthetic users against the isolated stack. Verify opt-out and operational pause; fetch/peek without reading; a stationary full text bubble after resume (no scroll); partial and oversized bubbles; mixed text/media; settings, keyboard, image viewer, chooser and Android notification shade over a visible bubble; account/room change while reads or writes are pending; and a stale row revision. Sender must see positive shared Read only for the confirmed exact version. Synthetic measurements are not evidence for system compositor, OEM or OS behavior. Keep default-off until signed-device results and isolated integration are recorded.
