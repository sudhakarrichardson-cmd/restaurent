# Chat ordering and agents

Customers order, and staff run the restaurant, by writing or speaking in Telugu
or English. Works on the local test page now; WhatsApp, Telegram and phone-quality
speech need accounts that nobody has opened yet.

## How it works

1. A message arrives at the gateway (`services/gateway`). Voice becomes text.
2. Core finds the restaurant and the person. The phone number decides the role:
   a staff number gets that staff member's rights, every other number is a customer.
3. One of 9 agents answers, using only Core's tools over MCP (`/mcp`). Prices,
   stock and times always come from Core.
4. **Every change is asked first.** Core stores the proposal, reads the person's own
   later "yes", checks that nothing changed meanwhile, and does it once.
5. Order updates (accepted, ready, on the way, cancelled) go back to the same chat.

The chef never gets prices or sales. Costs and margins are not available in chat at all.
Chat uses the same rules as the web shop: opening hours, delivery area, minimum order.

## Try it on your PC

With `npm run dev:core` and `npm run dev:chat` running, open <http://localhost:8788>.

| Talk as | Say |
|---|---|
| Customer | రెండు చికెన్ బిర్యానీ స్పైసీగా, ఒక కాఫీ ఇంటికి పంపండి |
| Customer | naa order ekkada undi? / order cancel cheyyandi / same order again |
| Owner | ఈరోజు అమ్మకాలు ఎంత? / butter naan price 85 cheyyandi |
| Cashier | orders / accept 1001 |
| Chef | orders / start 1001 / ready 1001 |
| Chef | stock / used 2 kg chicken / waste 1 l milk: went sour |
| Owner | stock / draft purchase / confirm po 1 / po 1 received |
| Any staff | attendance in / attendance out / my tasks |
| Customer | I want to book a table / my table booking status |
| Cashier | table bookings / confirm booking 1 |
| Anyone | manager tho matladali |

"Speak" uses the browser's own speech recognition (Chrome sends that sound to
Google). It shows the flow, not the quality of the real speech service.

**A person takes over:** log in to the web shop as owner, manager or cashier and
open **Chats**. Answering makes the assistant quiet in that chat until you hand it
back, or after 12 hours.

## Connect real services

All values go into `.env`, never into a chat. Restart `npm run dev:chat` afterwards.

**Telegram** (free, works from your PC): in Telegram write to `@BotFather`, send
`/newbot`, and put the token in `TELEGRAM_BOT_TOKEN`. Customers open
`https://t.me/<bot name>?start=demo-dosa-house`. Telegram does not tell us the phone
number; the bot asks for it with a button when it is needed.

**WhatsApp** (needs Meta business verification and a public https address, so not
from your PC): `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`,
`WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`; webhook address
`https://<server>/webhook/whatsapp`. More than 24 hours after a customer's last
message only templates approved by Meta may be sent: `WHATSAPP_TEMPLATE_<KIND>`, for
example `WHATSAPP_TEMPLATE_ORDER_ACCEPTED`. Without one that update is not sent.

**Speech** (Sarvam AI, paid per use): `SARVAM_API_KEY`; `VOICE_REPLIES=1` also answers
with voice. Without it, voice messages are answered with "please type".

**Claude** (optional, paid per use): `LLM_PROVIDER=claude` and `ANTHROPIC_API_KEY`
for sentences the rules do not understand. An answer with an amount that did not come
from Core is thrown away. The default model, Opus 5.6, needs 30-day data retention.
Declined requests are retried on another Claude model automatically.

## Shared or own number

By default all restaurants share one number or bot, and the link's restaurant code
picks one. For a restaurant's own number, set its `owner_config.channels.whatsapp.endpoint`
(phone number id) or `.telegram.endpoint` (bot id, the part of the token before `:`),
and add the credentials to `WHATSAPP_OWN_NUMBERS` or `TELEGRAM_OWN_BOT_TOKENS`.
There is no screen for this yet.

Switches: `modules.chat_ordering` and `modules.voice_ordering`, plus one switch per agent.

## Not included

- Bought prices, refunds, reports and corrections of attendance stay in the app.
- Paying online happens in the web shop, not in the chat.
- Assigning a delivery person, recording payments and inviting staff stay in the app.
- Price changes cannot be scheduled. No Chats screen in the Android app.
- Run one gateway process only: conversations are ordered in its memory.

## Tested

Automatic tests run the whole demo through the real gateway, agents, MCP and
Core, with stand-ins for WhatsApp, Telegram, Sarvam and Claude. **Never tested:** those
real services, and real Telugu speech.
