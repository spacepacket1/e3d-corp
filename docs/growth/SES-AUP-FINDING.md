# Finding: SES is NOT a permitted transport for this cold outreach (checked 2026-12-01)

**Conclusion: keep `acquisition.transport.aupVerified` false. Do not send this campaign through SES.** Not legal advice.

## What the primary sources say (read directly, not summarized)
- **AWS Acceptable Use Policy** (<https://aws.amazon.com/aup/>) prohibits using AWS "to distribute, publish, send, or facilitate the sending of unsolicited mass email or other messages, promotions, advertising, or solicitations (or 'spam')."
- **SES Sending review FAQs** (<https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html>) define it: *"Unsolicited emails are emails that the recipient didn't explicitly ask to receive."* Typical review triggers include *"Your emails appear to be unsolicited."* Guidance: *"Use only addresses that specifically requested your mail"* and *"Do not buy, rent, or share email addresses."* When an account is reviewed, SES asks: *"Have you acquired email addresses in any way other than a customer specifically interacting with you or your website and requesting emails from it?"*
- Reputation thresholds (<https://docs.aws.amazon.com/ses/latest/dg/reputationdashboardmessages.html>): bounce rate ≥5% triggers review and ≥10% may pause sending; complaint rate ≥0.1% triggers review and ≥0.5% may pause. At 50 messages, a single complaint is 2%.

## How this campaign maps
Our prospects are business addresses found by research or supplied in a CSV. None of them asked for the mail, so under SES's own definition it is unsolicited. The AUP's word "mass" leaves some room for 50 individually reviewed messages, but the enforcement FAQ's test ("specifically requested", "how did you acquire the addresses") is not one this campaign can pass, and the cost of being wrong is asymmetric: an SES pause or suspension can hit **production** mail from the same AWS account (receipts, verification, alerts). CAN-SPAM itself permits honest business-to-business email with an opt-out and a postal address; that is a legal question, separate from what SES permits.

## Options (owner decision)
| Option | Fit | Notes |
|---|---|---|
| **A. Human-reviewed 1:1 email from a normal business mailbox** (e.g. Google Workspace/Fastmail) on a dedicated sending subdomain | Closest to the plan. Each message is already individually human-approved. | Needs a new transport adapter (SMTP/API) and that provider's own terms checked; low volume (≤10/day) is normal sales email. Not built yet. |
| **B. SES for consent-based mail only** | Compatible with SES rules | Only to people who asked (sign-ups, inbound). Fits Phase 5 funnel later, not cold outreach. |
| **C. No cold email: draft-and-queue public/social replies and posts** | Already how X engagement works in this repo | Lower risk, lower reach. |

**Sender identity:** an `@e3d.ai` address is fine for truthful identity, but cold mail from the production domain risks its deliverability and its DMARC reputation for transactional mail (the domain was also the target of a DNS/mail hijack in November). Prefer a dedicated sending subdomain with its own SPF/DKIM/DMARC; keep production mail untouched.

## Config consequence
`aupVerified` stays `false`; the executor already refuses SES in that state (tested). Messaging identity and postal address can be set now in the private instance config; they are transport-independent.
