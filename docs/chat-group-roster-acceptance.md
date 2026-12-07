# Group member identity refresh: private-test checks

With the display-identity preview and its prerequisites already enabled on an isolated stack, use two synthetic members in the same group. Include a member who has not sent any chat messages. Ensure web and signed Android and iPhone are exercised against the same candidate.

1. While the observer keeps **Group members** open, change the other member's display name and profile photo. Once both changes are confirmed by the server, the active open roster should show both after its next successful automatic read (20 seconds after the previous successful read, plus request time). No history activity, manual refresh, or reopening should be necessary. Confirm payroll and other records that use legal identity are unchanged.
2. Test removal while the roster is open, and readdition with a new membership instance. Closing, switching rooms, changing accounts, going to the background or leaving Chat must stop the old visit. An old in-flight response must not populate a new visit. Reopen and confirm the current membership and photo.
3. Check manual refresh and the Retry button. During a successful refresh, existing rows stay visible; unchanged results do not flicker. If the read fails or is rejected, clear the previous roster and wait for an explicit retry. The app must not keep polling a closed or unavailable roster.
4. Check that a direct chat, support chat and a build using the disabled preview do not poll this group endpoint. Check ordinary chat still works.

Record the observer's platform and build, elapsed refresh time, and whether the actual rendered image changed. Synthetic tests are not proof of hosted or signed-device behavior; this does not authorize enabling a shared preview.
