# Bulk WhatsApp Messaging: What-Sender Study and a Compliant Design

## 1. What What-Sender is

- **Form:** A Chrome extension ("WhatSender") that runs inside **WhatsApp Web** and works with a personal or WhatsApp Business **app** account. Its listing says it can send "thousands of WhatsApp messages in a single click". The Chrome Web Store shows version 2.0.14, in-app purchases, and 8 languages.
- **How it sends:** It scripts the WhatsApp Web page in your browser. For each contact it opens the chat, fills in the message, attaches the media and clicks Send, with a delay between messages.
- **Typical features in this category:** contact import from CSV/Excel, `{name}`-style personalisation, image/file attachments with captions, random delays and batch pauses, scheduling, delivery reports, and number validation or contact "grabbing" from groups.
- **Caveat:** what-sender.com did not resolve from this environment, so this section comes from the Chrome Web Store, G2 and comparable extensions, not from the vendor's own pages.

## 2. Why this approach gets numbers banned

WhatsApp's Terms of Service forbid sending bulk or automated messages through unofficial clients and scripts. WhatsApp Web automation is exactly that. WhatsApp detects it from:

- many messages to people who don't have your number saved, or who never messaged you;
- recipients blocking or reporting you (the strongest signal);
- identical content sent to many chats;
- automation patterns: steady timing, round-the-clock sending, and DOM or script fingerprints.

"Anti-ban" features such as random delays, spinning message text and rotating numbers only make detection slower. They don't make the activity allowed, and banned numbers are often lost for good. **Spectre should not copy this part of What-Sender.**

## 3. The compliant route: WhatsApp Business Platform (Cloud API)

This is Meta's official API for sending at scale. Following its rules is what keeps a number safe.

| Rule | What it means for Spectre |
|---|---|
| **Opt-in required** | Message only contacts who agreed to receive WhatsApp messages from you. Store when, where and how each consent was given. |
| **Templates outside the 24h window** | Business-initiated messages must use pre-approved templates (Marketing / Utility / Authentication). Free-form text is allowed only within 24h of the customer's last message. |
| **Messaging limits** | Limits count **unique users** reached per rolling 24h. Since Oct 2025 they apply per **business portfolio**, shared across all its numbers. Limits rise as you send good-quality traffic, and upgrades now take about 6h. Read the current tier from the API (`whatsapp_business_manager_messaging_limit`). |
| **Quality rating** | Blocks, reports and low read rates lower the rating. A low rating can pause templates or cap limits. |
| **Per-user marketing limits** | Meta caps how many marketing templates one user receives across all businesses. Expect some messages to go undelivered, and don't retry them in a loop. |
| **Opt-out** | Honour STOP or "unsubscribe" replies at once and suppress that contact permanently. |
| **Throughput** | About 80 messages/second per number by default. This rate limit is separate from the messaging limit. |
| **Pricing** | Billed per delivered template message, by category and country. |

## 4. Proposed Spectre architecture

```
 Contacts (CSV import / API)
          │  must have opt-in record
          ▼
 ┌────────────────┐    ┌──────────────────┐
 │ Contact store  │───▶│ Audience builder │  tags, segments, suppression list
 └────────────────┘    └────────┬─────────┘
                                ▼
 ┌────────────────┐    ┌──────────────────┐
 │ Template sync  │───▶│ Campaign planner │  pick template + variables,
 │ (Graph API)    │    │                  │  schedule, preview cost
 └────────────────┘    └────────┬─────────┘
                                ▼
                       ┌──────────────────┐
                       │ Send queue       │  rate-limited worker:
                       │ (e.g. BullMQ)    │  - stay under tier (unique users/24h)
                       └────────┬─────────┘  - respect throughput, retry 429 w/ backoff
                                ▼            - halt if quality turns RED
                       Cloud API  POST /{phone-number-id}/messages
                                │
                                ▼
                       ┌──────────────────┐
                       │ Webhook receiver │  statuses (sent/delivered/read/failed),
                       │                  │  inbound replies → STOP handling,
                       └────────┬─────────┘  quality & template status changes
                                ▼
                       Reports dashboard
```

### Safeguards built in (the real "anti-ban")
1. **Consent gate:** the system will not queue a contact who has no opt-in record.
2. **Suppression list:** opt-outs, blocks and repeated failures are never messaged again.
3. **Tier-aware pacing:** each campaign is capped at the remaining unique-user budget for the rolling 24h. Anything left over moves to the next window.
4. **Quality circuit breaker:** pause campaigns automatically when the phone number's quality drops or a template is paused.
5. **Gradual ramp:** new numbers start with small, highly engaged segments to build quality before large sends.
6. **Frequency cap:** at most N marketing messages per contact per week (configurable).
7. **Clear identity and easy opt-out:** every marketing template names the business and says how to stop.

### Feature parity with What-Sender (done compliantly)
| What-Sender feature | Spectre equivalent |
|---|---|
| CSV/Excel import | CSV import plus an opt-in source column (required) |
| `{name}` personalisation | Template variables `{{1}}`, `{{2}}`… |
| Images/files with caption | Template header media (image/video/document) |
| Random delays | Not needed: the API handles pacing, and the queue enforces limits |
| Scheduling | Scheduled campaigns plus timezone-aware send windows |
| Delivery report | Webhook-driven sent/delivered/read/failed per contact |
| Auto-reply / chatbot | Inbound webhook → rules or bot within the 24h service window |
| Group contact grabbing | **Excluded:** no consent, and it violates policy |
| Number rotation | **Excluded:** it evades enforcement. Scale through limit tiers instead. |

## 5. Getting started checklist
1. Create a Meta Business portfolio and complete business verification.
2. Create a WhatsApp Business Account and register a phone number. That number can't stay active on the WhatsApp app at the same time.
3. Create a System User and a permanent access token.
4. Submit 2–3 templates (one utility, one marketing) and wait for approval.
5. Set up a webhook endpoint (HTTPS) and subscribe to `messages`, `message_template_status_update` and `phone_number_quality_update`.
6. Build an MVP: CSV import with opt-in → choose template → queued send → status dashboard.

Suggested stack: Node.js/TypeScript, Postgres, Redis + BullMQ for the queue, and Next.js for the dashboard.

## Sources
- [WhatSender – Chrome Web Store](https://chrome.google.com/webstore/detail/whatsender/hcddckfgihadahfdiefinmneegaoehdh?hl=en)
- [What-Sender reviews – G2](https://www.g2.com/products/what-sender/reviews)
- [Meta: Messaging Limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits)
- [Meta: Throughput](https://developers.facebook.com/documentation/business-messaging/whatsapp/throughput)
- [Meta: Per-user marketing template limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/per-user-limits/)
- [Meta: Pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
- [Meta: About the platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform/?locale=en_US)
- [Meta: Changelog](https://developers.facebook.com/documentation/business-messaging/whatsapp/changelog/)
