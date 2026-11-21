import { AppError } from '../lib/errors.ts';
import { api, UpstreamError, type Fetcher } from '../lib/http.ts';
import { clip, S, type ActionContext, type ConnectorDef } from './types.ts';

/** Shopify supports each Admin API version for roughly a year; bump this when a new stable version is adopted. */
const API_VERSION = '2025-01';
const DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

const clamp = (v: unknown, def: number, max: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};

/**
 * Shopify stores live on per-merchant hosts, so the base URL is derived from the shop domain.
 * SHOPIFY_API_BASE_OVERRIDE lets tests point every call at a local fake server.
 */
export function shopBase(_env: unknown, domain: string): string {
  return (process.env.SHOPIFY_API_BASE_OVERRIDE ?? `https://${domain}`).replace(/\/+$/, '');
}

/** "My-Store", "https://my-store.myshopify.com/admin", "admin.shopify.com/store/my-store" -> "my-store.myshopify.com" */
export function normalizeShopDomain(input: string): string {
  let s = String(input ?? '').trim().toLowerCase().replace(/^https?:\/\//, '');
  const admin = s.match(/^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/);
  if (admin) s = admin[1]!;
  s = s.split(/[/?#]/)[0] ?? '';
  if (s && !s.includes('.')) s = `${s}.myshopify.com`;
  return s;
}

function errorDetail(body: unknown): string {
  const er = (body as any)?.errors;
  if (!er) return '';
  if (typeof er === 'string') return er;
  if (Array.isArray(er)) return er.map(String).join('; ');
  if (typeof er === 'object') return Object.entries(er).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`).join('; ');
  return '';
}

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const detail = errorDetail(e.body) || e.message;
  if (e.status === 401) return new AppError(401, 'shopify_token_invalid', 'Shopify rejected the Admin API token. Reconnect Shopify in Apps.');
  if (e.status === 402) return new AppError(402, 'shopify_store_unavailable', 'This Shopify store is unavailable (it may be frozen or have an unpaid plan).');
  if (e.status === 403) {
    return new AppError(403, 'shopify_forbidden', `Shopify says the token is not allowed to do that (${detail}). Add the missing Admin API access scope to your custom app and reinstall it.`);
  }
  if (e.status === 404) return new AppError(404, 'shopify_not_found', 'Shopify could not find that. Check the id (and that it belongs to this store).');
  if (e.status === 422) return new AppError(422, 'shopify_rejected', `Shopify rejected the request: ${detail}`);
  if (e.status === 423) return new AppError(423, 'shopify_locked', 'This Shopify store is locked right now. Try again later.');
  if (e.status === 429) return new AppError(429, 'shopify_rate_limited', `Shopify is rate limiting this store${e.retryAfterSec ? ` (retry in ${e.retryAfterSec}s)` : ''}. It will retry shortly.`);
  return new AppError(502, 'shopify_error', `Shopify error: ${detail}`);
}

async function shopCall<T = any>(fetcher: Fetcher, domain: string, token: string, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  try {
    return await api<T>(fetcher, `${shopBase(undefined, domain)}/admin/api/${API_VERSION}/${path}`, {
      ...req,
      headers: { 'x-shopify-access-token': token, ...(req.headers || {}) },
    });
  } catch (e) {
    throw friendly(e);
  }
}

function shop<T = any>(ctx: Pick<ActionContext, 'fetch' | 'credentials' | 'connection'>, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  const raw = ctx.credentials.extra?.shopDomain || ctx.connection?.accountId || '';
  const domain = normalizeShopDomain(raw);
  if (!DOMAIN_RE.test(domain)) throw new AppError(400, 'bad_request', 'The Shopify store domain is missing from this connection. Reconnect Shopify in Apps.');
  return shopCall<T>(ctx.fetch, domain, ctx.credentials.accessToken, path, req);
}

const numericId = (v: unknown, field: string): string => {
  const s = String(v ?? '').trim();
  if (!/^\d{1,20}$/.test(s)) throw new AppError(400, 'bad_request', `${field} must be a numeric Shopify id.`);
  return s;
};

const fullName = (c: any) => [c?.first_name, c?.last_name].filter(Boolean).join(' ') || undefined;

function orderSummary(o: any) {
  const items: string[] = (Array.isArray(o.line_items) ? o.line_items : []).map((li: any) => `${li.quantity} x ${li.title}${li.variant_title ? ` (${li.variant_title})` : ''}`);
  return {
    id: String(o.id),
    name: o.name,
    created_at: o.created_at,
    total_price: o.total_price,
    currency: o.currency,
    financial_status: o.financial_status,
    fulfillment_status: o.fulfillment_status ?? 'unfulfilled',
    cancelled: Boolean(o.cancelled_at),
    customer: { name: fullName(o.customer), email: o.customer?.email ?? o.email ?? undefined },
    items: items.slice(0, 8),
    ...(items.length > 8 ? { more_items: items.length - 8 } : {}),
  };
}

export const shopify: ConnectorDef = {
  key: 'shopify',
  name: 'Shopify',
  category: 'Commerce',
  description: 'Look up orders and products in your Shopify store and keep stock levels up to date.',
  color: '#5E8E3E',
  icon: 'ShoppingBag',

  token: {
    helpUrl: 'https://help.shopify.com/en/manual/apps/app-types/custom-apps',
    instructions: [
      'In Shopify admin open Settings → Apps and sales channels → Develop apps and create a custom app.',
      'Under Configuration → Admin API access scopes enable read_orders, read_products, read_locations, read_inventory and write_inventory, then Install app.',
      'Copy the “Admin API access token” (starts with shpat_) — Shopify shows it only once — and paste it below with your store address.',
    ],
    fields: [
      { key: 'shopDomain', label: 'Store address', placeholder: 'my-store.myshopify.com', help: 'The .myshopify.com address from Settings → Domains (just “my-store” also works).' },
      { key: 'accessToken', label: 'Admin API access token', secret: true, placeholder: 'shpat_…' },
    ],
    verify: async (env, input) => {
      const domain = normalizeShopDomain(input.shopDomain || '');
      if (!DOMAIN_RE.test(domain)) {
        throw new AppError(400, 'bad_request', 'Enter your store’s .myshopify.com address, for example my-store.myshopify.com.');
      }
      const token = (input.accessToken || '').trim();
      if (!token || /\s/.test(token)) throw new AppError(400, 'bad_request', 'Paste your Shopify Admin API access token (it starts with shpat_).');
      let r: any;
      try {
        r = await shopCall<any>(env.fetch, domain, token, 'shop.json');
      } catch (e) {
        if (e instanceof AppError && e.code === 'shopify_token_invalid') {
          throw new AppError(400, 'bad_request', 'Shopify rejected that Admin API token. Check that you copied the full token and that the app is installed.');
        }
        if (e instanceof AppError && e.code === 'shopify_not_found') {
          throw new AppError(400, 'bad_request', `Shopify could not find a store at ${domain}. Check the store address.`);
        }
        throw e;
      }
      const s = r?.shop;
      if (!s?.name) throw new AppError(400, 'bad_request', `${domain} did not answer like a Shopify store. Check the store address.`);
      return {
        credentials: { accessToken: token, extra: { shopDomain: domain } },
        account: { id: domain, name: String(s.name), meta: { currency: s.currency, plan: s.plan_display_name ?? s.plan_name, primaryDomain: s.domain, country: s.country_name } },
      };
    },
  },

  triggers: [],

  actions: [
    {
      key: 'list_orders',
      title: 'List orders',
      description:
        'List recent orders from the Shopify store, newest first: order number, date, total, payment and fulfillment status, customer and a summary of items. Filter by status (open, closed, cancelled, any) and optionally by created_at_min. Without the read_all_orders scope Shopify only returns the last 60 days. Use the returned id with get_order for full details.',
      risk: 'read',
      params: S.object({
        status: S.enum(['any', 'open', 'closed', 'cancelled'], 'Order status filter (default any)'),
        limit: S.integer('How many orders (1-50, default 20)'),
        created_at_min: S.string('Only orders created on/after this ISO date, e.g. 2025-03-01'),
      }),
      run: async (ctx, p) => {
        const status = p.status === undefined || p.status === '' ? 'any' : String(p.status);
        if (!['any', 'open', 'closed', 'cancelled'].includes(status)) throw new AppError(400, 'bad_request', 'status must be one of: any, open, closed, cancelled.');
        let createdMin: string | undefined;
        if (p.created_at_min) {
          const d = new Date(String(p.created_at_min));
          if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', 'created_at_min must be a date like 2025-03-01.');
          createdMin = d.toISOString();
        }
        const r = await shop<any>(ctx, 'orders.json', {
          query: {
            status,
            limit: clamp(p.limit, 20, 50),
            created_at_min: createdMin,
            order: 'created_at desc',
            fields: 'id,name,email,created_at,total_price,currency,financial_status,fulfillment_status,cancelled_at,customer,line_items',
          },
        });
        return { orders: (Array.isArray(r.orders) ? r.orders : []).map(orderSummary) };
      },
    },
    {
      key: 'get_order',
      title: 'Get an order',
      description: 'Get the full details of one order by its id (from list_orders): items with prices and SKUs, totals, customer, shipping address, fulfillments with tracking numbers, tags and notes.',
      risk: 'read',
      params: S.object({ order_id: S.string('Shopify order id (the long number from list_orders, not the #1001 name)') }, ['order_id']),
      run: async (ctx, p) => {
        const id = numericId(p.order_id, 'order_id');
        const r = await shop<any>(ctx, `orders/${id}.json`);
        const o = r?.order;
        if (!o) throw new AppError(404, 'shopify_not_found', 'Shopify could not find that order.');
        const a = o.shipping_address;
        return {
          ...orderSummary(o),
          subtotal_price: o.subtotal_price,
          total_tax: o.total_tax,
          total_discounts: o.total_discounts,
          processed_at: o.processed_at,
          closed_at: o.closed_at,
          cancel_reason: o.cancel_reason ?? undefined,
          note: o.note ? clip(o.note, 500) : undefined,
          tags: o.tags || undefined,
          line_items: (Array.isArray(o.line_items) ? o.line_items : []).slice(0, 30).map((li: any) => ({
            title: li.title,
            variant: li.variant_title || undefined,
            sku: li.sku || undefined,
            quantity: li.quantity,
            price: li.price,
          })),
          shipping_address: a
            ? { name: a.name, address1: a.address1, address2: a.address2 || undefined, city: a.city, province: a.province, zip: a.zip, country: a.country, phone: a.phone || undefined }
            : undefined,
          fulfillments: (Array.isArray(o.fulfillments) ? o.fulfillments : []).map((f: any) => ({
            status: f.status,
            tracking_company: f.tracking_company || undefined,
            tracking_number: f.tracking_number || undefined,
            tracking_url: f.tracking_url || undefined,
          })),
        };
      },
    },
    {
      key: 'list_products',
      title: 'List products',
      description:
        'List products in the store with status, vendor and their variants (id, title, SKU, price, stock quantity and inventory_item_id). Optionally filter by exact product title. The inventory_item_id is needed for update_inventory.',
      risk: 'read',
      params: S.object({
        limit: S.integer('How many products (1-50, default 20)'),
        title: S.string('Only products with exactly this title'),
      }),
      run: async (ctx, p) => {
        const r = await shop<any>(ctx, 'products.json', {
          query: { limit: clamp(p.limit, 20, 50), title: p.title ? String(p.title) : undefined, fields: 'id,title,handle,status,vendor,product_type,variants' },
        });
        return {
          products: (Array.isArray(r.products) ? r.products : []).map((x: any) => ({
            id: String(x.id),
            title: x.title,
            status: x.status,
            vendor: x.vendor || undefined,
            product_type: x.product_type || undefined,
            variants: (Array.isArray(x.variants) ? x.variants : []).slice(0, 10).map((v: any) => ({
              id: String(v.id),
              title: v.title,
              sku: v.sku || undefined,
              price: v.price,
              inventory_quantity: v.inventory_quantity,
              inventory_item_id: v.inventory_item_id !== undefined ? String(v.inventory_item_id) : undefined,
            })),
            ...(Array.isArray(x.variants) && x.variants.length > 10 ? { more_variants: x.variants.length - 10 } : {}),
          })),
        };
      },
    },
    {
      key: 'list_locations',
      title: 'List inventory locations',
      description: 'List the store’s inventory locations (id, name, active). The location id is needed for update_inventory.',
      risk: 'read',
      params: S.object({}),
      run: async (ctx) => {
        const r = await shop<any>(ctx, 'locations.json');
        return { locations: (Array.isArray(r.locations) ? r.locations : []).map((l: any) => ({ id: String(l.id), name: l.name, active: Boolean(l.active), city: l.city || undefined, country: l.country_code || undefined })) };
      },
    },
    {
      key: 'update_inventory',
      title: 'Set stock level',
      description:
        'Set the available stock of one product variant at one location to an exact number (it overwrites the current quantity, it does not add to it). Needs inventory_item_id (from list_products) and location_id (from list_locations).',
      risk: 'write',
      params: S.object(
        {
          inventory_item_id: S.string('Inventory item id from list_products'),
          location_id: S.string('Location id from list_locations'),
          available: S.integer('The exact quantity that should be available (0 or more)'),
        },
        ['inventory_item_id', 'location_id', 'available'],
      ),
      summarize: (p) => `Set Shopify stock of inventory item ${p.inventory_item_id} at location ${p.location_id} to ${p.available}`,
      run: async (ctx, p) => {
        const itemId = numericId(p.inventory_item_id, 'inventory_item_id');
        const locationId = numericId(p.location_id, 'location_id');
        const available = Number(p.available);
        if (!Number.isInteger(available) || available < 0) throw new AppError(400, 'bad_request', 'available must be a whole number, 0 or more.');
        const r = await shop<any>(ctx, 'inventory_levels/set.json', {
          method: 'POST',
          json: { location_id: Number(locationId), inventory_item_id: Number(itemId), available },
        });
        const l = r?.inventory_level ?? {};
        return { updated: true, inventory_item_id: String(l.inventory_item_id ?? itemId), location_id: String(l.location_id ?? locationId), available: l.available ?? available, updated_at: l.updated_at };
      },
    },
  ],
};
