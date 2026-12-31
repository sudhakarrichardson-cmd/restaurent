# gateway: WhatsApp, Telegram and the local test page

`npm run dev:chat` starts it on :8788. It checks provider signatures, turns
voice into text, passes each message to Core and the agents, and sends the
answers and order updates. It never touches the database and holds no
restaurant data. The test page exists only with `ALLOW_DEV_AUTH=1`, on this
computer.

Setup and limits: [docs/chat-and-agents.md](../../docs/chat-and-agents.md).
