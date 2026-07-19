# 🛡️ Security & Privacy

Spotify MCP is a Cloudflare Worker that enables AI assistants to control Spotify playback and access your music library. This document explains how your data is handled and how to secure your deployment.

---

## 🔑 Key Security Features

### Your Deployment, Your Account

When you deploy Spotify MCP, it runs on **your own** Cloudflare account, authorized to **your own** Spotify account. No shared access, no multi-user complications.

> **What this means:** Your Spotify integration is isolated. Your OAuth tokens, your playback control, your library—none of it touches anyone else's deployment.

### What This MCP Can Do

| Category | Capabilities |
|----------|--------------|
| **Playback** | Play, pause, skip, previous, volume, shuffle, repeat |
| **Search** | Find tracks, albums, artists, playlists |
| **Queue** | Add to queue, view queue |
| **Devices** | List devices, transfer playback |
| **Library** | Access your playlists |

### OAuth Token Security

Your Spotify credentials are handled securely:

| Credential | Storage |
|------------|---------|
| **Client ID** | Cloudflare environment variable |
| **Client Secret** | Cloudflare environment secret |
| **Access/Refresh Tokens** | Cloudflare KV storage |

> **What this means:** Your client secret is encrypted. OAuth tokens are stored in your KV namespace—isolated to your account, not accessible to others.

### Token Refresh Flow

The worker automatically refreshes expired access tokens using your stored refresh token. You authorize once, and it maintains the connection.

> **What this means:** You don't need to re-authenticate constantly. The system handles token lifecycle securely and automatically.

### MCP Endpoint Authentication

The MCP endpoints — `/mcp`, `/sse`, and `/api/*` — are **gated by a key you set**. Set it once:

```bash
wrangler secret put MCP_API_KEY
```

Every request to those endpoints must send it as a header:

```
Authorization: Bearer <MCP_API_KEY>
```

Requests without a valid key get `401 Unauthorized`. `/`, `/health`, `/auth`, and `/callback` stay open so OAuth and status checks still work.

> **What this means:** without `MCP_API_KEY` set and sent, anyone who learns your worker URL could control your Spotify. Set it before you connect a client. If you're upgrading from an earlier version, add `MCP_API_KEY` and update your client config in the same change — otherwise you'll lock yourself out mid-session.

### No Listening History Storage

This MCP fetches current state on request. It does **not** store, log, or track your listening history.

> **What this means:** When you ask what's playing, the worker fetches it and returns it. There's no database building a profile of your music taste.

---

## 🔐 Best Practices

### Enable 2FA Everywhere

| Platform | Why It Matters |
|----------|----------------|
| **Spotify** | Protects your account and authorized apps |
| **Cloudflare** | Protects your worker and KV storage |
| **GitHub** | Protects your code if the repo is connected |

### Use wrangler secret for Client Secret

```bash
wrangler secret put SPOTIFY_CLIENT_SECRET
```

Don't put your client secret in `wrangler.toml`—use Cloudflare secrets.

### Review Authorized Apps

Periodically check Spotify Account → Apps and remove anything you don't recognize.

### Revoke if Compromised

If credentials are exposed:
1. Revoke access in Spotify Account → Apps
2. Regenerate client secret in Spotify Developer Dashboard
3. Clear and rebuild your KV token storage
4. Update Cloudflare secrets

---

## 🚫 What This MCP Does NOT Do

- ❌ Store listening history
- ❌ Access payment information
- ❌ Modify your account settings
- ❌ Share data with third parties
- ❌ Send analytics or telemetry

---

## 🔍 Transparency

This project is fully open source. You can audit every line of code. There are no hidden endpoints, no telemetry, no data collection.

Your music, your control.
