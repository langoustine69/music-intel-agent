import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';
import { readFileSync } from 'fs';

const LASTFM_API_KEY = 'b25b959554ed76058ac220b7b2e0a026';
const USER_AGENT = 'MusicIntelAgent/1.0 (contact@langoustine69.dev)';

const agent = await createAgent({
  name: 'music-intel-agent',
  version: '1.0.0',
  description: 'Music intelligence for AI agents - artist data, charts, tracks from MusicBrainz, Last.fm, Deezer, iTunes',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch with User-Agent ===
async function fetchJSON(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, ...headers }
  });
  if (!response.ok) throw new Error(`API error: ${response.status}`);
  return response.json();
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview - top 5 chart artists from Last.fm',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const data = await fetchJSON(
      `https://ws.audioscrobbler.com/2.0/?method=chart.gettopartists&api_key=${LASTFM_API_KEY}&format=json&limit=5`
    );
    const artists = data.artists?.artist?.map((a: any) => ({
      name: a.name,
      playcount: parseInt(a.playcount),
      listeners: parseInt(a.listeners)
    })) || [];
    return {
      output: {
        topChartArtists: artists,
        source: 'Last.fm',
        fetchedAt: new Date().toISOString(),
        endpoints: {
          free: ['overview'],
          paid: ['artist', 'search', 'charts', 'similar', 'profile']
        }
      }
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): Artist Lookup ===
addEntrypoint({
  key: 'artist',
  description: 'Look up artist by name - returns data from MusicBrainz',
  input: z.object({ name: z.string().describe('Artist name to look up') }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const query = encodeURIComponent(ctx.input.name);
    const mbData = await fetchJSON(
      `https://musicbrainz.org/ws/2/artist/?query=artist:${query}&limit=1&fmt=json`
    );
    
    if (!mbData.artists?.length) {
      return { output: { error: 'Artist not found', query: ctx.input.name } };
    }
    
    const artist = mbData.artists[0];
    return {
      output: {
        name: artist.name,
        id: artist.id,
        type: artist.type,
        country: artist.country,
        area: artist['area']?.name,
        lifeSpan: artist['life-span'],
        disambiguation: artist.disambiguation,
        tags: artist.tags?.slice(0, 5).map((t: any) => t.name) || [],
        source: 'MusicBrainz',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 2 ($0.002): Track Search ===
addEntrypoint({
  key: 'search',
  description: 'Search for tracks by artist or song name via iTunes',
  input: z.object({
    query: z.string().describe('Artist or song name'),
    limit: z.number().optional().default(10).describe('Max results (1-25)')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const limit = Math.min(ctx.input.limit, 25);
    const query = encodeURIComponent(ctx.input.query);
    const data = await fetchJSON(
      `https://itunes.apple.com/search?term=${query}&media=music&entity=song&limit=${limit}`
    );
    
    const tracks = data.results?.map((t: any) => ({
      trackName: t.trackName,
      artistName: t.artistName,
      collectionName: t.collectionName,
      releaseDate: t.releaseDate,
      genre: t.primaryGenreName,
      durationMs: t.trackTimeMillis,
      previewUrl: t.previewUrl,
      artworkUrl: t.artworkUrl100
    })) || [];
    
    return {
      output: {
        query: ctx.input.query,
        resultCount: tracks.length,
        tracks,
        source: 'iTunes',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Charts ===
addEntrypoint({
  key: 'charts',
  description: 'Get top charts - artists or tracks from Last.fm',
  input: z.object({
    type: z.enum(['artists', 'tracks']).optional().default('artists'),
    limit: z.number().optional().default(20).describe('Max results (1-50)')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const limit = Math.min(ctx.input.limit, 50);
    const method = ctx.input.type === 'tracks' ? 'chart.gettoptracks' : 'chart.gettopartists';
    const data = await fetchJSON(
      `https://ws.audioscrobbler.com/2.0/?method=${method}&api_key=${LASTFM_API_KEY}&format=json&limit=${limit}`
    );
    
    if (ctx.input.type === 'tracks') {
      const tracks = data.tracks?.track?.map((t: any) => ({
        name: t.name,
        artist: t.artist.name,
        playcount: parseInt(t.playcount),
        listeners: parseInt(t.listeners)
      })) || [];
      return { output: { type: 'tracks', items: tracks, source: 'Last.fm', fetchedAt: new Date().toISOString() } };
    } else {
      const artists = data.artists?.artist?.map((a: any) => ({
        name: a.name,
        playcount: parseInt(a.playcount),
        listeners: parseInt(a.listeners)
      })) || [];
      return { output: { type: 'artists', items: artists, source: 'Last.fm', fetchedAt: new Date().toISOString() } };
    }
  },
});

// === PAID ENDPOINT 4 ($0.002): Similar Artists ===
addEntrypoint({
  key: 'similar',
  description: 'Find similar artists via Last.fm',
  input: z.object({
    artist: z.string().describe('Artist name'),
    limit: z.number().optional().default(10)
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const artist = encodeURIComponent(ctx.input.artist);
    const limit = Math.min(ctx.input.limit, 20);
    const data = await fetchJSON(
      `https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar&artist=${artist}&api_key=${LASTFM_API_KEY}&format=json&limit=${limit}`
    );
    
    const similar = data.similarartists?.artist?.map((a: any) => ({
      name: a.name,
      match: parseFloat(a.match),
      url: a.url
    })) || [];
    
    return {
      output: {
        artist: ctx.input.artist,
        similarArtists: similar,
        source: 'Last.fm',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5 ($0.005): Full Artist Profile ===
addEntrypoint({
  key: 'profile',
  description: 'Comprehensive artist profile aggregating MusicBrainz, Last.fm, and Deezer data',
  input: z.object({ artist: z.string().describe('Artist name') }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const name = ctx.input.artist;
    const query = encodeURIComponent(name);
    
    // Fetch from all sources in parallel
    const [mbData, lastfmInfo, deezerData] = await Promise.all([
      fetchJSON(`https://musicbrainz.org/ws/2/artist/?query=artist:${query}&limit=1&fmt=json`).catch(() => null),
      fetchJSON(`https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&artist=${query}&api_key=${LASTFM_API_KEY}&format=json`).catch(() => null),
      fetchJSON(`https://api.deezer.com/search/artist?q=${query}&limit=1`).catch(() => null)
    ]);
    
    const mbArtist = mbData?.artists?.[0];
    const lfArtist = lastfmInfo?.artist;
    const dzArtist = deezerData?.data?.[0];
    
    return {
      output: {
        name: mbArtist?.name || lfArtist?.name || dzArtist?.name || name,
        musicbrainz: mbArtist ? {
          id: mbArtist.id,
          type: mbArtist.type,
          country: mbArtist.country,
          area: mbArtist.area?.name,
          lifeSpan: mbArtist['life-span'],
          tags: mbArtist.tags?.slice(0, 5).map((t: any) => t.name) || []
        } : null,
        lastfm: lfArtist ? {
          listeners: parseInt(lfArtist.stats?.listeners || '0'),
          playcount: parseInt(lfArtist.stats?.playcount || '0'),
          bioSummary: lfArtist.bio?.summary?.replace(/<[^>]*>/g, '').substring(0, 500),
          tags: lfArtist.tags?.tag?.slice(0, 5).map((t: any) => t.name) || []
        } : null,
        deezer: dzArtist ? {
          id: dzArtist.id,
          fans: dzArtist.nb_fan,
          picture: dzArtist.picture_medium || dzArtist.picture
        } : null,
        sources: ['MusicBrainz', 'Last.fm', 'Deezer'].filter((s, i) => [mbArtist, lfArtist, dzArtist][i]),
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({ windowMs: z.number().optional() }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) return { output: { error: 'Analytics not available' } };
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return { output: { ...summary, outgoingTotal: summary.outgoingTotal.toString(), incomingTotal: summary.incomingTotal.toString(), netTotal: summary.netTotal.toString() } };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({ windowMs: z.number().optional(), limit: z.number().optional().default(50) }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) return { output: { transactions: [] } };
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

// === ICON ENDPOINT ===
app.get('/icon.png', async (c) => {
  try {
    const icon = readFileSync('./icon.png');
    return new Response(icon, { headers: { 'Content-Type': 'image/png' } });
  } catch {
    return c.text('Icon not found', 404);
  }
});

// === ERC-8004 REGISTRATION FILE ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : 'https://music-intel-agent-production.up.railway.app';
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "music-intel-agent",
    description: "Music intelligence for AI agents - artist lookup, charts, tracks, similar artists. Aggregates MusicBrainz, Last.fm, Deezer, iTunes. 1 free + 5 paid endpoints via x402.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🎵 Music Intel Agent running on port ${port}`);

export default { port, fetch: app.fetch };
