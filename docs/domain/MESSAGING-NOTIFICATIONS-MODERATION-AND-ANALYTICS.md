# Messaging, Notifications, Moderation, and Analytics

**Status:** Specified — Not Executed — Not Verified  
**Normative owner:** engagement, content trust, telemetry behavior  
**Decision coverage:** `DEC-051`, `DEC-052`, `DEC-063`–`DEC-065`, `DEC-105`, `DEC-122`, `DEC-123`, `DEC-162`, `DEC-167`, `DEC-174`, `DEC-176`

Messaging is scoped to a private offering or transaction and supports permitted attachment/block/report/moderation/retention behavior. It is not a general inbox or public Q&A. Notifications may use in-app, email, Web Push/VAPID, and optional transactional SMS; delivery is asynchronous/idempotent and never reverses a committed Purchase/Booking. Notification history distinguishes attempted, accepted by provider, and confirmed information where available; it never falsely says “read.”

Moderation receives listing/media/review/message reports and uses evidence, policy, risk tier, reason, scope, appeal, audit, and restricted suspension. It does not make legal judgments or autonomous irreversible financial decisions. Public media/video requires accessibility metadata and quarantine.

Analytics is a minimized first-party typed PostgreSQL projection for Vendor operations/funnel and Platform health. It excludes session replay, fingerprinting, third-party behavioral analytics, and cross-Vendor visibility. Personalization is explicit opt-in. Search/realtime/analytics events are projections and must be rebuildable from transactional truth.

## Local Phase 05 C05 engagement implementation — 2026-10-14

Product/Service saves and Vendor follows retain the Phase 01 ownership/workspace boundary; their owners may remove saved relationships after withdrawal. Saved searches preserve typed discovery filters and legacy rows, with scoped list/create/remove and idempotent current-state recovery. This persistence never opts the Customer into personalization.

Vendor Owners submit immutable Vendor updates, optionally anchored to a published owned offering. Pending text becomes public only after dedicated scoped Trust moderation with actual recent MFA. Public Vendor destinations and current followed-update lists contain only published content under live Vendor/offering visibility. Reports retain visibility until a human decision; private reporter statements are withheld from Vendor reads. Adverse content decisions have audited independent appeal resolution. Original authors cannot moderate their own updates after a role transition. There are no public comments or follower-to-follower relationships.

Private inquiries are unique to one Customer/workspace/offering, preserving the offering's original kind/title/version. Customer and current Vendor Owner access is derived from that scope; dedicated scoped Trust may review, without participant messaging rights. Lists require an offering anchor. Participant blocks stop both parties' new messages and only that participant's unblock removes their block. Withdrawal/restriction stops new inquiry commitments while retained authorized history remains available. Human thread restriction redacts other participants' messages/attachments from participant reads; Trust retains original evidence and an independent reviewer resolves participant appeals. Reports preserve evidence without revealing their private statements to the other participant.

Inquiry images have a private thread-bound media kind. Current participants alone upload, and only their own scanned/processed/human-moderated thread assets can enter messages. Recipients gain private API access after sharing; unrelated actors and public media/gallery paths remain denied. Changed role/grant/thread moderation state is checked on authoritative reads, including replay. All new content/history is immutable with complete version/projection and exact ownership guards; audit/realtime payloads carry references rather than message text or attachment objects. Existing signed moderation-preview grants retain their bounded expiry. Retention/rights, notification channel delivery and formal target/provider/accessibility/public-release gates remain separate. All development and verification are local.

## Local C06/C07 — 2026-10-14

Durable minimal in-app notifications, prospective default-off email/update preferences, immutable delivery attempts, stable retries and customer-visible failure recovery are implemented locally. Local sink acceptance is labeled; live Resend/webhooks/suppression and optional Push/SMS acceptance remain open. Personalization is explicit per User/workspace and withdrawal preserves saved relationships. Daily typed first-party analytics is an advisory rebuildable outbox projection with current Owner/Platform scope and no Customer/session/device/search/message data. Governing retention, rights (C08), independent accessibility and formal target/provider/phase/public-release gates remain open.
