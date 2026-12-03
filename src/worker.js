// Spotify Cloud MCP - Cloudflare Worker
// SSE-based MCP server for Spotify integration

const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_URL = 'https://api.spotify.com/v1';

// MCP Tool definitions
const TOOLS = [
  {
    name: 'spotify_now_playing',
    description: 'Get the currently playing track',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'spotify_play',
    description: 'Start or resume playback',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'Spotify URI to play (optional)' },
        context_uri: { type: 'string', description: 'Context URI (album/playlist) to play from' }
      },
      required: []
    }
  },
  {
    name: 'spotify_pause',
    description: 'Pause playback',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'spotify_next',
    description: 'Skip to next track',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'spotify_previous',
    description: 'Go to previous track',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'spotify_search',
    description: 'Search for tracks, albums, artists, or playlists',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        type: { type: 'string', description: 'Type: track, album, artist, playlist', default: 'track' },
        limit: { type: 'number', description: 'Number of results (1-50)', default: 10 }
      },
      required: ['query']
    }
  },
  {
    name: 'spotify_queue',
    description: 'Add a track to the queue',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'Spotify URI of the track to queue' }
      },
      required: ['uri']
    }
  },
  {
    name: 'spotify_volume',
    description: 'Set playback volume',
    inputSchema: {
      type: 'object',
      properties: {
        volume: { type: 'number', description: 'Volume level 0-100' }
      },
      required: ['volume']
    }
  },
  {
    name: 'spotify_shuffle',
    description: 'Toggle shuffle mode',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'boolean', description: 'Shuffle on/off' }
      },
      required: ['state']
    }
  },
  {
    name: 'spotify_repeat',
    description: 'Set repeat mode',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', description: 'Repeat mode: track, context, or off' }
      },
      required: ['state']
    }
  },
  {
    name: 'spotify_devices',
    description: 'Get available playback devices',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'spotify_transfer',
    description: 'Transfer playback to a different device',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Target device ID' }
      },
      required: ['device_id']
    }
  },
  {
    name: 'spotify_playlists',
    description: 'Get user playlists',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of playlists (1-50)', default: 20 }
      },
      required: []
    }
  },
  {
    name: 'spotify_get_queue',
    description: 'Get the current playback queue',
    inputSchema: { type: 'object', properties: {}, required: [] }
  }
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      // Authorization must be preflight-allowed for the authed Nexus calls
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // ── INBOUND AUTH (audit fix #3, 2026-07-06) ──────────────────────────
    // Fail-closed bearer on the control + token-touching surfaces (/mcp,
    // /sse, /api/*). Deliberately open: '/', '/health' (status only) and
    // '/auth' + '/callback' — those are the OAuth flow, hit by the browser
    // and Spotify's redirect, which cannot carry our bearer.
    if (path === '/mcp' || path === '/sse' || path.startsWith('/api/')) {
      const authHeader = request.headers.get('Authorization') || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      if (!env.MCP_API_KEY || token !== env.MCP_API_KEY) {
        return Response.json({ error: 'unauthorized' }, { status: 401, headers: corsHeaders });
      }
    }

    try {
      // Route handling
      if (path === '/' || path === '') {
        return new Response(
          'Spotify Cloud MCP\n\n/auth - Connect Spotify\n/callback - OAuth callback\n/health - Check status\n/sse - MCP SSE endpoint\n/mcp - MCP HTTP endpoint',
          { headers: { 'Content-Type': 'text/plain', ...corsHeaders } }
        );
      }

      if (path === '/health') {
        const hasToken = !!(await env.KV?.get('spotify_access_token'));
        return Response.json({
          status: hasToken ? 'authenticated' : 'not_authenticated',
          message: hasToken ? 'Spotify connected' : 'Need to authenticate at /auth'
        }, { headers: corsHeaders });
      }

      if (path === '/auth') {
        const redirectUri = `${url.origin}/callback`;
        const scopes = [
          'user-read-playback-state',
          'user-modify-playback-state',
          'user-read-currently-playing',
          'playlist-read-private',
          'playlist-read-collaborative'
        ].join(' ');

        const authUrl = `${SPOTIFY_AUTH_URL}?` + new URLSearchParams({
          client_id: env.SPOTIFY_CLIENT_ID,
          response_type: 'code',
          redirect_uri: redirectUri,
          scope: scopes
        });

        return Response.redirect(authUrl, 302);
      }

      if (path === '/callback') {
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');

        if (error) {
          return new Response(`Auth error: ${error}`, { status: 400, headers: corsHeaders });
        }

        if (!code) {
          return new Response('No code provided', { status: 400, headers: corsHeaders });
        }

        const redirectUri = `${url.origin}/callback`;
        const tokenResponse = await fetch(SPOTIFY_TOKEN_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': 'Basic ' + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: code,
            redirect_uri: redirectUri
          })
        });

        const tokens = await tokenResponse.json();

        if (tokens.error) {
          return new Response(`Token error: ${tokens.error}`, { status: 400, headers: corsHeaders });
        }

        // Store tokens in KV
        await env.KV.put('spotify_access_token', tokens.access_token);
        await env.KV.put('spotify_refresh_token', tokens.refresh_token);
        await env.KV.put('spotify_token_expires', String(Date.now() + tokens.expires_in * 1000));

        return new Response('Spotify connected! You can close this window.', {
          headers: { 'Content-Type': 'text/plain', ...corsHeaders }
        });
      }

      if (path === '/sse') {
        return handleSSE(request, env);
      }

      if (path === '/mcp') {
        return handleMCP(request, env, corsHeaders);
      }

      // REST API endpoints for TriadNexus
      if (path === '/api/now-playing') {
        try {
          const data = await spotifyAPI('/me/player/currently-playing', env);
          if (!data || !data.item) {
            return Response.json({ is_playing: false }, { headers: corsHeaders });
          }
          return Response.json({
            is_playing: data.is_playing,
            track: {
              name: data.item.name,
              artist: data.item.artists.map(a => a.name).join(', '),
              album: data.item.album.name,
              album_art: data.item.album.images?.[0]?.url,
              duration_ms: data.item.duration_ms,
              progress_ms: data.progress_ms
            }
          }, { headers: corsHeaders });
        } catch (error) {
          return Response.json({ error: error.message }, { status: 500, headers: corsHeaders });
        }
      }

      if (path === '/api/play' && request.method === 'POST') {
        try {
          await spotifyAPI('/me/player/play', env, { method: 'PUT' });
          return Response.json({ success: true }, { headers: corsHeaders });
        } catch (error) {
          return Response.json({ error: error.message }, { status: 500, headers: corsHeaders });
        }
      }

      if (path === '/api/pause' && request.method === 'POST') {
        try {
          await spotifyAPI('/me/player/pause', env, { method: 'PUT' });
          return Response.json({ success: true }, { headers: corsHeaders });
        } catch (error) {
          return Response.json({ error: error.message }, { status: 500, headers: corsHeaders });
        }
      }

      if (path === '/api/next' && request.method === 'POST') {
        try {
          await spotifyAPI('/me/player/next', env, { method: 'POST' });
          return Response.json({ success: true }, { headers: corsHeaders });
        } catch (error) {
          return Response.json({ error: error.message }, { status: 500, headers: corsHeaders });
        }
      }

      if (path === '/api/previous' && request.method === 'POST') {
        try {
          await spotifyAPI('/me/player/previous', env, { method: 'POST' });
          return Response.json({ success: true }, { headers: corsHeaders });
        } catch (error) {
          return Response.json({ error: error.message }, { status: 500, headers: corsHeaders });
        }
      }

      return new Response('Spotify MCP Server. POST to /mcp for MCP protocol.', { headers: corsHeaders });

    } catch (error) {
      console.error('Worker error:', error);
      return new Response(`Error: ${error.message}`, { status: 500, headers: corsHeaders });
    }
  }
};

// SSE Handler for MCP
async function handleSSE(request, env) {
  const url = new URL(request.url);

  if (request.method === 'GET') {
    // Send the endpoint event and close - MCP client will then POST to /mcp
    const endpointMessage = `event: endpoint\ndata: ${url.origin}/mcp\n\n`;

    return new Response(endpointMessage, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }

  return new Response('Method not allowed', { status: 405 });
}

// HTTP MCP Handler
async function handleMCP(request, env, corsHeaders) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: corsHeaders });
  }

  const body = await request.json();
  const { method, params, id } = body;

  let result;

  try {
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'spotify-cloud', version: '1.0.0' }
        };
        break;

      case 'tools/list':
        result = { tools: TOOLS };
        break;

      case 'tools/call':
        result = await handleToolCall(params.name, params.arguments || {}, env);
        break;

      default:
        result = { error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (error) {
    result = { error: { code: -32603, message: error.message } };
  }

  return Response.json({ jsonrpc: '2.0', id, result }, { headers: corsHeaders });
}

// Get valid access token (refresh if needed)
async function getAccessToken(env) {
  const token = await env.KV?.get('spotify_access_token');
  const expires = await env.KV?.get('spotify_token_expires');
  const refreshToken = await env.KV?.get('spotify_refresh_token');

  if (!token) {
    throw new Error('Not authenticated. Visit /auth to connect Spotify.');
  }

  // Check if token is expired (with 5 min buffer)
  if (expires && Date.now() > parseInt(expires) - 300000) {
    // Refresh the token
    const response = await fetch(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken
      })
    });

    const tokens = await response.json();
    if (tokens.error) {
      throw new Error(`Token refresh failed: ${tokens.error}`);
    }

    await env.KV.put('spotify_access_token', tokens.access_token);
    await env.KV.put('spotify_token_expires', String(Date.now() + tokens.expires_in * 1000));
    if (tokens.refresh_token) {
      await env.KV.put('spotify_refresh_token', tokens.refresh_token);
    }

    return tokens.access_token;
  }

  return token;
}

// Spotify API call helper (retries once on 401 with fresh token)
async function spotifyAPI(endpoint, env, options = {}, _retried = false) {
  const token = await getAccessToken(env);
  const response = await fetch(`${SPOTIFY_API_URL}${endpoint}`, {
    ...options,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options.headers
    }
  });

  if (response.status === 204) {
    return { success: true };
  }

  // On 401, force a token refresh and retry once
  if (response.status === 401 && !_retried) {
    await env.KV.put('spotify_token_expires', '0');
    return spotifyAPI(endpoint, env, options, true);
  }

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Spotify API error (${response.status}): ${error}`);
  }

  // Some endpoints (e.g. POST /me/player/queue) answer 200 with a non-JSON
  // body, so parse defensively instead of assuming JSON.
  const text = await response.text();
  if (!text) {
    return { success: true };
  }
  try {
    return JSON.parse(text);
  } catch {
    return { success: true };
  }
}

// Handle MCP tool calls
async function handleToolCall(name, args, env) {
  try {
    let result;

    switch (name) {
      case 'spotify_now_playing': {
        const data = await spotifyAPI('/me/player/currently-playing', env);
        if (!data || !data.item) {
          result = { message: 'Nothing currently playing' };
        } else {
          result = {
            track: data.item.name,
            artist: data.item.artists.map(a => a.name).join(', '),
            album: data.item.album.name,
            progress_ms: data.progress_ms,
            duration_ms: data.item.duration_ms,
            is_playing: data.is_playing,
            uri: data.item.uri
          };
        }
        break;
      }

      case 'spotify_play': {
        const body = {};
        if (args.uri) body.uris = [args.uri];
        if (args.context_uri) body.context_uri = args.context_uri;
        await spotifyAPI('/me/player/play', env, {
          method: 'PUT',
          body: Object.keys(body).length ? JSON.stringify(body) : undefined
        });
        result = { success: true, message: 'Playback started' };
        break;
      }

      case 'spotify_pause': {
        await spotifyAPI('/me/player/pause', env, { method: 'PUT' });
        result = { success: true, message: 'Playback paused' };
        break;
      }

      case 'spotify_next': {
        await spotifyAPI('/me/player/next', env, { method: 'POST' });
        result = { success: true, message: 'Skipped to next track' };
        break;
      }

      case 'spotify_previous': {
        await spotifyAPI('/me/player/previous', env, { method: 'POST' });
        result = { success: true, message: 'Went to previous track' };
        break;
      }

      case 'spotify_search': {
        const type = args.type || 'track';
        const limit = Math.min(args.limit || 10, 50);
        const data = await spotifyAPI(
          `/search?q=${encodeURIComponent(args.query)}&type=${type}&limit=${limit}`,
          env
        );

        const key = type + 's';
        result = {
          type,
          items: data[key]?.items?.map(item => ({
            name: item.name,
            uri: item.uri,
            ...(type === 'track' && { artist: item.artists?.map(a => a.name).join(', '), album: item.album?.name }),
            ...(type === 'artist' && { followers: item.followers?.total }),
            ...(type === 'album' && { artist: item.artists?.map(a => a.name).join(', '), total_tracks: item.total_tracks }),
            ...(type === 'playlist' && { owner: item.owner?.display_name, tracks: item.tracks?.total })
          })) || []
        };
        break;
      }

      case 'spotify_queue': {
        await spotifyAPI(`/me/player/queue?uri=${encodeURIComponent(args.uri)}`, env, { method: 'POST' });
        result = { success: true, message: 'Added to queue' };
        break;
      }

      case 'spotify_volume': {
        const vol = Math.max(0, Math.min(100, args.volume));
        await spotifyAPI(`/me/player/volume?volume_percent=${vol}`, env, { method: 'PUT' });
        result = { success: true, message: `Volume set to ${vol}%` };
        break;
      }

      case 'spotify_shuffle': {
        await spotifyAPI(`/me/player/shuffle?state=${args.state}`, env, { method: 'PUT' });
        result = { success: true, message: `Shuffle ${args.state ? 'enabled' : 'disabled'}` };
        break;
      }

      case 'spotify_repeat': {
        await spotifyAPI(`/me/player/repeat?state=${args.state}`, env, { method: 'PUT' });
        result = { success: true, message: `Repeat set to ${args.state}` };
        break;
      }

      case 'spotify_devices': {
        const data = await spotifyAPI('/me/player/devices', env);
        result = {
          devices: data.devices?.map(d => ({
            id: d.id,
            name: d.name,
            type: d.type,
            is_active: d.is_active,
            volume: d.volume_percent
          })) || []
        };
        break;
      }

      case 'spotify_transfer': {
        await spotifyAPI('/me/player', env, {
          method: 'PUT',
          body: JSON.stringify({ device_ids: [args.device_id] })
        });
        result = { success: true, message: 'Playback transferred' };
        break;
      }

      case 'spotify_playlists': {
        const limit = Math.min(args.limit || 20, 50);
        const data = await spotifyAPI(`/me/playlists?limit=${limit}`, env);
        result = {
          playlists: data.items?.map(p => ({
            name: p.name,
            uri: p.uri,
            id: p.id,
            tracks: p.tracks?.total,
            owner: p.owner?.display_name
          })) || []
        };
        break;
      }

      case 'spotify_get_queue': {
        const data = await spotifyAPI('/me/player/queue', env);
        result = {
          currently_playing: data.currently_playing ? {
            name: data.currently_playing.name,
            artist: data.currently_playing.artists?.map(a => a.name).join(', '),
            uri: data.currently_playing.uri
          } : null,
          queue: data.queue?.slice(0, 20).map(t => ({
            name: t.name,
            artist: t.artists?.map(a => a.name).join(', '),
            uri: t.uri
          })) || []
        };
        break;
      }

      default:
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }

    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };

  } catch (error) {
    return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
  }
}
