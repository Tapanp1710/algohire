# AlgoHire — demo video storyboard

Duration 107.4 s · 1920×1080 · 30 fps · H.264 + AAC · narration: Sarvam `bulbul:v3`, speaker `ashutosh`, pace 1.2, en-IN.

The video contains only the architecture diagram and real footage of the running website. There are no title cards. The role label at the top of each website scene names the person acting.

| # | Time | Role | On screen | Narration |
|---|---|---|---|---|
| 1 | 0:00.0–0:22.4 | — | Architecture diagram: workflow, issuance and verification services, each with its own database, connected through RabbitMQ events (transactional outbox to idempotent consumers). | AlgoHire is a certificate platform for skills training, built as three independent services. Workflow handles batches, rules and approvals. Issuance generates and delivers certificates. And verification answers public and partner checks. Each service owns its own database, and they talk only through events, so one failure never stops the others. |
| 2 | 0:22.4–0:34.3 | Training centre | centre1 creates batch B-WEB101-C1-20261128-6F7F and drags in a CSV with bad rows; the row-level errors appear and nothing is saved. | It starts with the training centre, which creates a batch and uploads its candidates as a CSV file. Every row is validated. If anything is wrong, the centre sees exactly which row, and nothing is saved. |
| 3 | 0:34.3–0:47.5 | Training centre | The corrected CSV gives 5/8 eligible under rule v1 (attendance ≥ 75%, marks ≥ 60%); a candidate failing both criteria is shown with an explanation of each. | Each candidate is then checked against the course rule. Here it is: 75% attendance and 60% marks. Every result explains what failed, and records the rule version that was used. |
| 4 | 0:47.5–0:58.0 | State officer | state1 marks Kavya Menon eligible; an empty reason is refused; the reason is recorded and the override appears in the audit history. | The State Officer can override a decision, but only with a written reason. And the original decision stays in the audit trail. |
| 5 | 0:58.0–1:13.4 | District officers → State officer | The second district approval (Rahul, after Priya), then the state's final approval; 6 certificates are issued with delivery status; the PDF with its QR code is shown. | Next, two different District Officers must approve the batch. The same officer can't approve it twice. After the State Officer's final approval, every eligible candidate gets a PDF certificate with a QR code, sent by WhatsApp, or by SMS as a backup. |
| 6 | 1:13.4–1:24.2 | Employers & public (no login) | The public page verifies AH-2026-G96SFWTG as valid, then shows a revoked and a replaced certificate. | Employers and the public can verify a certificate without logging in, by scanning its QR code or typing the ID. Revoked or replaced certificates always show as not valid. |
| 7 | 1:24.2–1:35.6 | Administrator | The administrator raises the WEB101 pass mark to 65%: 113 → 93 eligible, with centre-wise changes and affected candidates; the read-only notice is shown. | Before changing a rule, an administrator can run the Policy Impact Simulator to see who would be affected and how each centre's pass rate would move, without changing any records. |
| 8 | 1:35.6–1:47.4 | Developer / operations | Failure Observatory: a worker crash is injected; the recovery log shows crashed → retry_claimed → issued; 1 certificate issued; >1 valid certificates = 0. | And when something fails? Here, a worker crashes while generating a certificate. The job is retried, the certificate is issued exactly once, and there are no duplicates. |

## Verified facts

- The override took effect, with its reason recorded.
- 6 certificates were issued for the demo batch.
- Crash recovery attempts: crashed → retry_claimed → issued, with exactly 1 certificate and 0 duplicates.
- All services were healthy after recording.

## Not shown

- **Override requests.** The implemented override is a direct State Officer/admin action that needs a reason; there is no request or approval workflow for overrides.
- **No quality-team stage.** There is no separate review for large batches.
- **QR scanning.** It is represented by entering the ID, which opens the same page as the QR code.
