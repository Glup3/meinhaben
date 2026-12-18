import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { listingsSchema } from '../data/schemas';
import { ID, SellerError, allRecords, ownListing, pb, photos, photoURL, validId, type RecordData } from './server';

const server = new McpServer({ name: 'meinhaben', version: '1.0.0' });
const id = z.string().regex(ID);
const listings = 'collections/listings/records';
const images = 'collections/listing_images/records';
const withURL = (photo: RecordData) => ({ ...photo, url: photoURL(photo) });
type Session = { seller: RecordData; token: string };

let sessionToken = '';
async function run(action: (session: Session) => Promise<unknown>) {
  try {
    const identity = process.env.SELLER_EMAIL;
    const password = process.env.SELLER_PASSWORD;
    if (!identity || !password) throw new SellerError(401, 'Configure SELLER_EMAIL and SELLER_PASSWORD.');
    let auth;
    if (sessionToken) {
      try { auth = await pb('collections/sellers/auth-refresh', sessionToken, 'POST'); }
      catch (error) {
        if (!(error instanceof SellerError && [401, 403].includes(error.status))) throw error;
        sessionToken = '';
      }
    }
    auth ??= await pb('collections/sellers/auth-with-password', '', 'POST', { identity, password });
    if (auth.record.collectionName !== 'sellers' || auth.record.enabled !== true) {
      throw new SellerError(403, 'Enabled seller required.');
    }
    sessionToken = auth.token;
    const result = await action({ seller: auth.record, token: auth.token });
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  } catch (error) {
    if (error instanceof SellerError && [401, 403].includes(error.status)) sessionToken = '';
    return { isError: true, content: [{ type: 'text' as const, text: error instanceof SellerError ? error.message : 'Listing operation failed.' }] };
  }
}

server.registerTool('list_categories', {
  description: 'List categories and IDs for listing creation.', inputSchema: z.strictObject({}),
}, () => run(({ token }) => allRecords('categories', 'sort=sort_order', token)));

server.registerTool('list_listings', {
  description: 'List your drafts and published listings.', inputSchema: z.strictObject({}),
}, () => run(({ token, seller }) => allRecords('listings',
  'sort=id&filter=' + encodeURIComponent(`owner="${validId(seller.id)}"`), token)));

server.registerTool('get_listing', {
  description: 'Read your listing with ordered photos and URLs.', inputSchema: z.strictObject({ id }),
}, ({ id }) => run(async ({ token, seller }) => ({
  ...await ownListing(id, token, seller), photos: (await photos(id, token)).map(withURL),
})));

const fields = listingsSchema.pick({
  title: true, description: true, category: true, price_cents: true, condition: true, details: true,
}).extend({ category: id }).strict();

server.registerTool('create_listing', {
  description: 'Create a private draft. Supply a fresh 15-character lowercase alphanumeric id. Retry with the same id to retrieve the existing listing.',
  inputSchema: fields.extend({ id, details: fields.shape.details.optional() }),
}, ({ id, ...data }) => run(async ({ token, seller }) => {
  try { return await ownListing(id, token, seller); }
  catch (error) { if (!(error instanceof SellerError && error.status === 404)) throw error; }
  return pb(listings, token, 'POST', {
    details: [], ...data, id, owner: seller.id, slug: `artikel-${id}`, published: false, status: 'available',
  });
}));

server.registerTool('update_listing', {
  description: 'Edit supplied fields only. Published changes are immediately public.',
  inputSchema: fields.partial().extend({ id, status: listingsSchema.shape.status.optional() }),
}, ({ id, ...changes }) => run(async ({ token, seller }) => {
  await ownListing(id, token, seller);
  if (!Object.keys(changes).length) throw new SellerError(400, 'Provide at least one change.');
  return pb(`${listings}/${id}`, token, 'PATCH', changes);
}));

server.registerTool('set_publication', {
  description: 'Publish a listing with photos or return it to draft.',
  inputSchema: z.strictObject({ id, published: z.boolean() }),
}, ({ id, published }) => run(async ({ token, seller }) => {
  const current = await ownListing(id, token, seller);
  if (current.published === published) return current;
  return pb(`${listings}/${id}`, token, 'PATCH', { published, published_at: published ? new Date().toISOString() : '' });
}));

server.registerTool('upload_photo', {
  description: 'Append a base64 photo (10 MiB max, no data URI). Supply a fresh photo_id and reuse it for retries.',
  inputSchema: z.strictObject({
    id, photo_id: id, base64: z.base64().min(4).max(13981016),
    mime: z.enum(['image/jpeg', 'image/png', 'image/webp']), alt: z.string().trim().min(1).max(500),
  }),
}, ({ id, photo_id, base64, mime, alt }) => run(async ({ token, seller }) => {
  await ownListing(id, token, seller);
  const current = await photos(id, token);
  const existing = current.find(p => p.id === photo_id);
  if (existing) return withURL(existing);
  const bytes = Buffer.from(base64, 'base64');
  if (current.length >= 30 || bytes.length > 10 * 1024 * 1024) throw new SellerError(400, 'Limit of 30 photos and 10 MiB per photo.');
  const body = new FormData();
  body.set('id', photo_id);
  body.set('listing', id);
  body.set('alt', alt);
  body.set('image', new Blob([bytes], { type: mime }), 'photo.' + mime.split('/')[1]);
  body.set('sort_order', String(Math.max(0, ...current.map(p => p.sort_order)) + 1));
  return withURL(await pb(images, token, 'POST', body));
}));

server.registerTool('arrange_photos', {
  description: 'Put photo IDs in cover-first order. Omitted photos stay at the end. Only IDs in remove are deleted.',
  inputSchema: z.strictObject({ id, order: z.array(id), remove: z.array(id).optional() }),
}, ({ id, order, remove = [] }) => run(async ({ token, seller }) => {
  const listing = await ownListing(id, token, seller);
  const current = await photos(id, token);
  const requested = [...order, ...remove];
  if (new Set(requested).size !== requested.length || order.some(key => !current.some(p => p.id === key))) {
    throw new SellerError(400, 'Invalid photo selection. Read the listing again.');
  }
  order.push(...current.filter(p => !requested.includes(p.id)).map(p => p.id));
  if (listing.published && !order.length) throw new SellerError(400, 'Keep at least one published photo.');
  // Stage above existing positions to satisfy the unique index during swaps.
  let stage = Math.max(0, ...current.map(p => p.sort_order)) + 1;
  for (const photo of current) await pb(`${images}/${photo.id}`, token, 'PATCH', { sort_order: stage++ });
  for (const [sort_order, key] of order.entries()) await pb(`${images}/${key}`, token, 'PATCH', { sort_order });
  for (const photo of current.filter(p => remove.includes(p.id))) await pb(`${images}/${photo.id}`, token, 'DELETE');
  return (await photos(id, token)).map(withURL);
}));

await server.connect(new StdioServerTransport());
