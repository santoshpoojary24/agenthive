# Free voice: answer calls without a phone company

AgentHive ships a small program, the **voice gateway**, that lets your AI employees answer calls that reach a server you run yourself. It is a SIP endpoint: any SIP phone app, FreeSWITCH, Asterisk or a SIP trunk can call it, and it passes the call's audio to the same Gemini voice pipeline the Twilio and Telnyx lines use. No Twilio, Telnyx or other calling account is involved.

Read the next section first. "Free" means *the software and the SIP-to-SIP path*. It does not mean a phone number, and this page does not pretend otherwise.

## What is free, and what is not

| You want | Free? | Notes |
|---|---|---|
| The gateway software | Yes | Open source in `voice-gateway/`, one file, no dependencies to install. |
| Calls from a SIP phone app (Linphone, Zoiper, MicroSIP, a desk phone) straight to your server | Yes | SIP-to-SIP calls cost nothing; you only need a server with a public address (or a VPN) and open UDP ports. |
| A real phone number that ordinary phones can dial | **No** | A phone number and the minutes on the phone network are sold by carriers. Any "free" number you find comes with limits or a catch; that is the carrier's business, not something AgentHive can change. If you already have a number from a SIP provider, you can point it at this gateway (see "Putting a phone system in front"). |
| WhatsApp calls | Mostly | Meta's pricing page says user-initiated calls to your business number are free (page updated July 2026). It is not "no setup": you need a verified WhatsApp Business account on the Cloud API with calling switched on, a daily messaging limit of at least 2,000 recipients (not needed for the sandbox), and a SIP server that speaks Meta's encrypted media (see below). Business-initiated calls are charged by Meta. |
| Instagram calls | Not possible | Instagram has no calling API for businesses or apps. |
| The AI's voice (Gemini Live) | Depends on Google | The gateway does not change what Google charges for your API key. Check your Gemini plan and its limits in Google AI Studio. |

## How it fits together

```
 SIP phone app ──SIP/RTP (G.711 μ-law, UDP)──►  voice gateway  ──HTTPS + WebSocket──►  AgentHive ──► Gemini Live
 FreeSWITCH / Asterisk / SIP trunk ───────────►  (this program)       (the same audio stream Twilio uses)
```

- The gateway listens for SIP calls on one UDP port and carries the audio on a range of UDP ports.
- When a call arrives it asks AgentHive, over HTTPS, whether to answer. AgentHive checks that the AI employee is set up, that the workspace has budget left and that it is not too busy, and replies with a one-use audio address (or a refusal that becomes a SIP 480 or 486).
- The audio is then streamed to AgentHive as the same μ-law WebSocket messages Twilio and Telnyx use, so transcripts, summaries, notes, the knowledge base, usage limits, "Calls" history and hand-off all work exactly as they do on the other lines.
- When the caller talks over the AI, queued speech is thrown away at once (barge-in). When the AI says goodbye, the whole goodbye is played before the gateway hangs up.

## Set it up in five minutes (SIP phone app to your own server)

You need a computer or server with Node 22 or newer that your phone can reach, and an AgentHive that is running at a public https address (see the README: the gateway fetches its instructions from it).

1. **Make the line.** In AgentHive open **Apps**, choose **WhatsApp / other voice line**, name it (for example "Free SIP line"), set **Kind of calls** to `phone` and **Provider format** to `sip`, and connect.
2. **Choose who answers.** Open **Team → an AI employee → Voice**, turn on **Answer calls**, and switch on the new line. Press **Show the webhook address**: it shows the line address (it contains a secret) and the commands to run the gateway.
3. **Run the gateway** on the server:

   ```bash
   curl -O https://YOUR-AGENTHIVE/downloads/agenthive-gateway.mjs
   LINE_URL='https://YOUR-AGENTHIVE/voice/in/<line>/<secret>' \
   SIP_ALLOW='YOUR.PHONE.IP.ADDRESS' \
   node agenthive-gateway.mjs
   ```

   Developers working from the source can use `npm run gateway:start` (runs the TypeScript directly) or `npm run gateway` (builds the single file and copies it to `web/public/downloads/`).
4. **Open the firewall** for the gateway: UDP `5090` (calls) and UDP `20000-20199` (audio). Nothing else.
5. **Call it.** In your SIP phone app call `sip:anything@YOUR-SERVER:5090` (the part before the @ does not matter). The call appears in **Calls** with a transcript. Some phone apps only place calls from a configured account; if yours does, add any placeholder account first. If it does not connect, see Troubleshooting.

Use **Test the connection** on the line in Apps: it checks the AgentHive side (public address, Gemini key, who answers, last call).

## Settings

Everything is an environment variable. `node agenthive-gateway.mjs --help` prints this list.

| Variable | Default | Meaning |
|---|---|---|
| `LINE_URL` | (required) | The line address from AgentHive. Treat it like a password. |
| `SIP_PORT` | `5090` | UDP port for calls. |
| `SIP_HOST` | `0.0.0.0` | Address to listen on. |
| `SIP_ALLOW` | `127.0.0.1` | **Who may call**: comma-separated IPv4 addresses or ranges (`203.0.113.7,10.0.0.0/8`). Packets from anyone else are ignored without a reply. |
| `PUBLIC_IP` | worked out | The address callers should send audio to. Set it when the server is behind NAT (a cloud server with a separate public address, a home router). |
| `RTP_PORTS` | `20000-20199` | UDP range for audio. Each call uses one port; open the range in your firewall. |
| `MAX_CALLS` | `5` | Calls at the same time. Extra callers get "486 Busy Here". |
| `WS_BASE` | none | Only if the gateway reaches AgentHive by another address than its public one, for example `ws://10.0.0.5:3000`. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. The log is one JSON object per line and never contains the line secret or a call ticket. |

A wrong setting stops the program at start with a sentence saying what to fix.

## Keeping it safe

The gateway answers calls that cost you money (every call uses your Gemini key), so it is closed by default.

- **`SIP_ALLOW` is the lock.** The default lets only the same computer call. Add exactly the addresses that should be able to call: your phone system, your office, or your VPN range. Do not use `0.0.0.0/0` on a public server: scanners will find a SIP port within hours, and every one of their calls would reach your AI.
- **There is no SIP password.** The gateway does not do digest authentication or registration; the address allow-list is the only check. If your callers have changing addresses, put them on a VPN (WireGuard, Tailscale) and allow the VPN range.
- **Other limits** apply on top: at most `MAX_CALLS` at once, at most 20 calls a minute from one address, and AgentHive's own per-workspace limits, AI budget, call time limit and Pause.
- **Firewall.** Allow only UDP `SIP_PORT` and the `RTP_PORTS` range from the addresses in `SIP_ALLOW` (for example with `ufw allow from 203.0.113.7 to any port 5090 proto udp` and the same for `20000:20199`). Because the gateway ignores other addresses without replying, it cannot be used to bounce traffic at someone else. A fail2ban rule is not needed for that reason, though you can match the log line "ignored a packet from an address that is not allowed" if you want one.
- **The line secret.** If the line address leaks, disconnect the line in Apps and connect it again; a new address is made.
- **No encryption.** SIP over UDP and RTP are not encrypted. Keep the path between your phone system and the gateway on a machine, a private network or a VPN you trust. (Calls over the public phone network are not encrypted either.)

## Putting a phone system in front (FreeSWITCH, Asterisk, a SIP trunk)

This is how you would connect a real phone number or WhatsApp to the gateway. The gateway itself only speaks plain RTP with G.711 μ-law, so the phone system does the heavy lifting: it terminates the provider's trunk (with its passwords, registration and encryption), converts the audio to μ-law, and places a normal SIP call to the gateway.

Run the gateway on the same machine (`SIP_ALLOW=127.0.0.1`) or on a private network, and add a route to your phone system. For FreeSWITCH this is a dialplan extension of this shape:

```xml
<extension name="agenthive-ai">
  <condition field="destination_number" expression="^(\+?\d{6,15})$">
    <action application="answer"/>
    <action application="set" data="absolute_codec_string=PCMU"/>
    <action application="bridge" data="sofia/external/${destination_number}@127.0.0.1:5090"/>
  </condition>
</extension>
```

`${caller_id_number}` and `${destination_number}` become the call's "from" and "to" in **Calls**. For Asterisk, Kamailio or another system, send a G.711 μ-law (PCMU) SIP call to `IP:5090` in whichever way that system does it.

**WhatsApp** reaches your server over Meta's SIP interface, which uses TLS signalling and encrypted audio (SDES or WebRTC) with Opus (G.711 is also offered), and needs the setup described in Meta's "Cloud API Calling" documentation. A phone system such as FreeSWITCH or Asterisk is what terminates that and converts to μ-law for the gateway; the gateway cannot talk to Meta directly. The Telnyx route in the "WhatsApp / other voice line" instructions remains the way that needs no phone system of your own.

## What it supports, and what it does not

Supported: inbound calls over SIP/UDP; G.711 μ-law (PCMU); re-INVITE (so phone systems can refresh or move a call), CANCEL, OPTIONS pings, retransmissions; callers behind NAT (the gateway sends audio back to where the caller's audio comes from, for addresses on `SIP_ALLOW` only); several calls at once; an AI that hangs up (the gateway sends BYE and repeats it until answered).

Not supported:

- Calls the AI starts (outbound). Use the Twilio line for call-backs.
- SIP registration (the gateway cannot sign in to a provider), SIP passwords, TLS, encrypted audio, IPv6.
- Codecs other than G.711 μ-law (a call that offers only A-law, G.729 or Opus is refused with "488 Not Acceptable Here"; the reason is in the gateway's log).
- Key presses (DTMF) are ignored.
- One gateway process serves one line. To serve several lines, run several processes on different ports.

## Troubleshooting

| What you see | Do this |
|---|---|
| The phone app says it cannot connect, and the gateway log shows "ignored a packet from an address that is not allowed" | Add that address to `SIP_ALLOW`. |
| The phone app rings, then "503" | The gateway could not get an answer from AgentHive. Look at the log line "a call could not be answered": it says whether the address was refused (wrong `LINE_URL`, or the line's format is not `sip`) or AgentHive could not be reached. |
| "480 Temporarily Unavailable" | AgentHive refused: no AI employee is chosen for the line, **Answer calls** is off, the AI employee is paused, there is no Gemini key, or the AI budget is used up. The reason is in **Calls** as a missed call. |
| "486 Busy Here" | `MAX_CALLS` calls are already live, or the workspace has too many calls in progress. |
| "488 Not Acceptable Here" | The call does not offer G.711 μ-law or uses encrypted audio. Set the phone app or phone system to PCMU / G.711u with plain RTP. |
| The call connects but you hear nothing, or the AI hears nothing | Almost always the audio ports: open `RTP_PORTS` in the firewall, and set `PUBLIC_IP` if the server is behind NAT. |
| The AI answers but speaks after a long pause | That is Gemini Live's start-up time plus the network between the gateway and AgentHive. Run the gateway close to AgentHive. |

## How the gateway talks to AgentHive (for developers)

1. `POST {LINE_URL}` with JSON `{"from": "+9198…", "to": "+1415…", "callId": "<SIP Call-ID>"}`. Answers: `{"action":"stream","url":"wss://…/voice/stream/phone?ticket=…","callId":"call_…"}` or `{"action":"reject","code":480|486,"reason":"…"}`. The line's format must be `sip`; other formats answer with XML for their own provider.
2. The gateway opens the WebSocket and sends Twilio's media-stream messages: `connected`, then `start` (with `mediaFormat: audio/x-mulaw, 8000 Hz`), then `media` messages with 20 ms of μ-law each. AgentHive sends back `media` (any size), `clear` (caller interrupted) and `mark` (echoed once everything before it has been played).
3. When AgentHive closes the WebSocket the gateway sends BYE; when the caller sends BYE the gateway sends `stop` and closes it.

The code is in `voice-gateway/src/`: `sip.ts` (messages), `rtp.ts` (packets and the 20 ms playout queue), `bridge.ts` (one call's audio), `gateway.ts` (the SIP server), `index.ts` (settings).

## What has and has not been tested

Tested automatically (`npm test`): the SIP and SDP parsing against hand-written messages, RTP packets byte for byte, the playout queue, the allow-list, and a full call between a **simulated SIP phone** and the real AgentHive server with a simulated Gemini: answering, ACK, caller audio reaching the AI, AI audio coming back at 20 ms a packet, interruption, goodbye then BYE, BYE retransmission, INVITE and 200 OK retransmission, re-INVITE, CANCEL, busy, refused offers, refused addresses, rate limit, a wrong line address, the built single-file program started as its own process and stopped with SIGTERM.

**Not tested** (be honest with yourself before relying on it):

- Any real SIP phone app, desk phone, FreeSWITCH, Asterisk, SIP trunk or carrier. The FreeSWITCH extension above is written from its documentation and has not been run.
- WhatsApp calling, and any call over the public phone network.
- Callers behind real NAT or a real firewall; packet loss, jitter and audio quality on real networks (the gateway has no jitter buffer: it passes audio on as it arrives).
- Delay and audio quality with the real Gemini Live service.
- Running for days under load.

Treat your first real call as a test, and look at the gateway's log while you make it.
