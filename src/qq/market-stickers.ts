import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, type LlmProviderConfig } from '../config.ts';
import { mimeForFormat, normalizeImageForModel, sniffImage } from '../media/normalize.ts';
import { resolveProviderApiKey, resolveProviderUrls } from '../runtime/llm-providers.ts';

export interface MarketStickerItem {
  id: string; // `${packId}:${faceId}`
  packId: string;
  packName: string;
  faceId: string;
  name: string;
  desc: string;
  usage: string;
  originalTags: string[];
  tags: string[];
  assetFile: string; // relative to assetsDir
}

export interface MarketPackSummary {
  id: string;
  name: string;
  installed: boolean;
  count: number;
  annotatedCount?: number;
  items: MarketStickerItem[];
}

interface CatalogFile {
  version: 1;
  packs: Array<{ id: string; name: string; installedAt: string; items: MarketStickerItem[] }>;
}

const PACK_ID_RE = /^[1-9]\d{0,9}$/;
const FACE_ID_RE = /^[a-f0-9]{32}$/i;
const CDN_BASE = 'https://i.gtimg.cn/club/item/parcel';

export function parseMarketPackReference(input: unknown): string {
  const raw = String(input ?? '').trim();
  if (PACK_ID_RE.test(raw)) return raw;
  if (/^https?:\/\//i.test(raw)) {
    const u = new URL(raw);
    if (u.hostname !== 'zb.vip.qq.com' || u.pathname.replace(/\/$/, '') !== '/hybrid/emoticonmall/detail') {
      throw new Error('请粘贴 QQ 商城表情包详情链接（zb.vip.qq.com/hybrid/emoticonmall/detail?id=...）或纯数字包 ID');
    }
    const id = String(u.searchParams.get('id') ?? '').trim();
    if (PACK_ID_RE.test(id)) return id;
  }
  throw new Error('无效的商城表情包 ID 或链接');
}

function cleanText(value: unknown, max = 160): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function detectExt(buf: Buffer): string {
  const info = sniffImage(buf);
  if (info?.format === 'gif') return 'gif';
  if (info?.format === 'png') return 'png';
  if (info?.format === 'webp') return 'webp';
  return 'jpg';
}

export class MarketStickerStore {
  private readonly rootDir: string;
  private readonly storeDir: string;
  private readonly catalogPath: string;
  private readonly assetsDir: string;
  private readonly fetchImpl: typeof fetch;
  private catalog: CatalogFile = { version: 1, packs: [] };

  constructor(opts: { rootDir: string; fetchImpl?: typeof fetch }) {
    this.rootDir = opts.rootDir;
    this.storeDir = path.join(opts.rootDir, 'state', 'market-stickers');
    this.catalogPath = path.join(this.storeDir, 'catalog.json');
    this.assetsDir = path.join(this.storeDir, 'assets');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.catalogPath, 'utf8')) as Partial<CatalogFile>;
      if (Array.isArray(raw.packs)) this.catalog = { version: 1, packs: raw.packs };
    } catch {
      this.catalog = { version: 1, packs: [] };
    }
  }

  private save(): void {
    atomicWriteJson(this.catalogPath, this.catalog);
  }

  listInstalledPacks(): MarketPackSummary[] {
    return this.catalog.packs.map((p) => ({
      id: p.id,
      name: p.name,
      installed: true,
      count: p.items.length,
      annotatedCount: p.items.filter((i) => Boolean(i.usage)).length,
      items: p.items,
    }));
  }

  listLocalCandidateIds(extraDirs: readonly string[] = []): string[] {
    const ids = new Set<string>();
    const scanDirs = [
      path.resolve(this.rootDir, 'state', 'market-sticker-packs'),
      ...extraDirs.filter(Boolean),
    ];
    for (const dir of scanDirs) {
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const m = ent.isDirectory() ? /^([1-9]\d{0,9})$/.exec(ent.name) : /^([1-9]\d{0,9})\.zip$/i.exec(ent.name);
          if (m) ids.add(m[1]);
        }
      } catch {}
    }
    return [...ids];
  }

  private async fetchManifest(packId: string): Promise<{ id: string; name: string; items: MarketStickerItem[] }> {
    const url = `${CDN_BASE}/${packId.slice(-1)}/${packId}.json`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) throw new Error(`腾讯商城不存在编号为 ${packId} 的表情包`);
    if (!res.ok) throw new Error(`读取腾讯商城清单失败（HTTP ${res.status}）`);
    const text = (await res.text()).replace(/^\uFEFF/, '');
    const data = JSON.parse(text) as { id?: string | number; name?: string; imgs?: Array<{ id?: string; name?: string; keywords?: unknown }> };
    if (String(data.id) !== packId || !data.name || !Array.isArray(data.imgs) || !data.imgs.length) {
      throw new Error('商城清单缺少包名或表情列表');
    }
    const packName = cleanText(data.name, 80);
    const seen = new Set<string>();
    const items: MarketStickerItem[] = [];
    for (const img of data.imgs) {
      const faceId = String(img?.id ?? '').toLowerCase();
      if (!FACE_ID_RE.test(faceId) || seen.has(faceId)) continue;
      seen.add(faceId);
      const name = cleanText(img.name, 60);
      const originalTags = [...new Set((Array.isArray(img.keywords) ? img.keywords : []).map((k) => cleanText(k, 24)).filter(Boolean))];
      items.push({
        id: `${packId}:${faceId}`,
        packId,
        packName,
        faceId,
        name,
        desc: name || originalTags.join('、') || packName,
        usage: '',
        originalTags,
        tags: originalTags.slice(0, 5),
        assetFile: '',
      });
    }
    return { id: packId, name: packName, items };
  }

  private async fetchCdnImage(faceId: string, preferOriginal: boolean): Promise<Buffer> {
    const base = `${CDN_BASE}/item/${faceId.slice(0, 2)}/${faceId}`;
    const files = preferOriginal ? ['raw300.gif', '300x300.png', '200x200.png'] : ['300x300.png', '200x200.png', 'raw300.gif'];
    for (const file of files) {
      const res = await this.fetchImpl(`${base}/${file}`, { signal: AbortSignal.timeout(15_000) });
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`下载商城表情失败（HTTP ${res.status}）`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0 && buf.length <= 10 * 1024 * 1024) return buf;
    }
    throw new Error(`腾讯商城缺少该表情的图片（${faceId}）`);
  }

  async lookupPack(refOrId: string): Promise<MarketPackSummary> {
    const id = parseMarketPackReference(refOrId);
    const installed = this.catalog.packs.find((p) => p.id === id);
    if (installed) {
      return {
        id: installed.id,
        name: installed.name,
        installed: true,
        count: installed.items.length,
        annotatedCount: installed.items.filter((i) => Boolean(i.usage)).length,
        items: installed.items,
      };
    }
    const remote = await this.fetchManifest(id);
    return { id: remote.id, name: remote.name, installed: false, count: remote.items.length, items: remote.items };
  }

  async installPack(refOrId: string): Promise<MarketPackSummary> {
    const id = parseMarketPackReference(refOrId);
    const existing = this.catalog.packs.find((p) => p.id === id);
    if (existing) return this.lookupPack(id);

    const remote = await this.fetchManifest(id);
    const packDir = path.join(this.assetsDir, id);
    fs.mkdirSync(packDir, { recursive: true });

    const savedItems: MarketStickerItem[] = [];
    for (const item of remote.items) {
      const buf = await this.fetchCdnImage(item.faceId, true);
      const ext = detectExt(buf);
      const rel = `${id}/${item.faceId}.${ext}`;
      fs.writeFileSync(path.join(this.assetsDir, rel), buf);
      savedItems.push({ ...item, assetFile: rel });
    }
    this.catalog.packs.push({ id: remote.id, name: remote.name, installedAt: new Date().toISOString(), items: savedItems });
    this.save();
    return this.lookupPack(id);
  }

  removePack(packId: string): boolean {
    const id = parseMarketPackReference(packId);
    const before = this.catalog.packs.length;
    this.catalog.packs = this.catalog.packs.filter((p) => p.id !== id);
    if (this.catalog.packs.length === before) return false;
    this.save();
    try { fs.rmSync(path.join(this.assetsDir, id), { recursive: true, force: true }); } catch {}
    return true;
  }

  updateStickerMeta(stickerId: string, patch: { desc?: string; tags?: string[]; usage?: string }): MarketStickerItem {
    const item = this.findSticker(stickerId);
    if (!item) throw new Error(`找不到商城表情：${stickerId}`);
    if (patch.desc !== undefined) item.desc = cleanText(patch.desc, 160) || item.name || item.packName;
    if (patch.usage !== undefined) item.usage = cleanText(patch.usage, 160);
    if (Array.isArray(patch.tags)) item.tags = patch.tags.map((t) => cleanText(t, 24)).filter(Boolean).slice(0, 5);
    this.save();
    return item;
  }

  findSticker(ref: string): MarketStickerItem | null {
    const needle = String(ref ?? '').trim().toLowerCase();
    if (!needle) return null;
    for (const pack of this.catalog.packs) {
      for (const item of pack.items) {
        if (item.id.toLowerCase() === needle || item.faceId.toLowerCase() === needle) return item;
      }
    }
    return null;
  }

  readStickerBytes(stickerId: string): { item: MarketStickerItem; buffer: Buffer; mimeType: string } {
    const item = this.findSticker(stickerId);
    if (!item || !item.assetFile) throw new Error(`找不到已安装的商城表情：${stickerId}`);
    const abs = path.join(this.assetsDir, item.assetFile);
    if (!fs.existsSync(abs)) throw new Error('商城表情本地缓存文件缺失，请重新安装该包');
    const buffer = fs.readFileSync(abs);
    const info = sniffImage(buffer);
    return { item, buffer, mimeType: info ? mimeForFormat(info.format) : 'image/png' };
  }

  async readPreviewBytes(packId: string, faceId: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const cleanPack = parseMarketPackReference(packId);
    const cleanFace = String(faceId ?? '').trim().toLowerCase();
    if (!FACE_ID_RE.test(cleanFace)) throw new Error('无效的商城表情编号');
    const installed = this.findSticker(`${cleanPack}:${cleanFace}`);
    if (installed?.assetFile) {
      const abs = path.join(this.assetsDir, installed.assetFile);
      if (fs.existsSync(abs)) {
        const buffer = fs.readFileSync(abs);
        const info = sniffImage(buffer);
        return { buffer, mimeType: info ? mimeForFormat(info.format) : 'image/png' };
      }
    }
    const buffer = await this.fetchCdnImage(cleanFace, false);
    const info = sniffImage(buffer);
    return { buffer, mimeType: info ? mimeForFormat(info.format) : 'image/png' };
  }

  searchStickers(query: string, limit = 8): Array<{ id: string; packName: string; name: string; desc: string; tags: string[]; usage?: string }> {
    const all = this.catalog.packs.flatMap((p) => p.items);
    const max = Math.min(20, Math.max(1, limit));
    const q = String(query ?? '').trim().normalize('NFKC').toLowerCase();
    if (!q) {
      return all.slice(0, max).map((i) => ({
        id: i.id, packName: i.packName, name: i.name, desc: i.desc, tags: i.tags, ...(i.usage ? { usage: i.usage } : {}),
      }));
    }
    const tokens = [...new Set(q.split(/[\s,，、。！？!?/]+/).filter((t) => t.length >= 1))];
    const scored = all
      .map((item) => {
        const fields = [item.name, item.desc, item.usage, item.packName, ...item.tags, ...item.originalTags]
          .join(' ')
          .normalize('NFKC')
          .toLowerCase();
        let score = 0;
        if (fields.includes(q)) score += 10;
        for (const tok of tokens) {
          if (fields.includes(tok)) score += tok.length >= 2 ? 4 : 1;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, max);

    return scored.map(({ item: i }) => ({
      id: i.id, packName: i.packName, name: i.name, desc: i.desc, tags: i.tags, ...(i.usage ? { usage: i.usage } : {}),
    }));
  }

  /** Optional 1-click AI vision annotation using an existing OpenAI-compatible provider from llmProviders. */
  async annotatePackWithVision(packId: string, provider: LlmProviderConfig, model: string): Promise<{ annotated: number; total: number }> {
    const id = parseMarketPackReference(packId);
    const pack = this.catalog.packs.find((p) => p.id === id);
    if (!pack) throw new Error(`尚未安装商城包 ${id}`);
    const urls = resolveProviderUrls(provider);
    if (!urls.chatCompletionsUrl) throw new Error(`供应商 ${provider.id} 未配置 OpenAI 兼容聊天地址`);
    const key = resolveProviderApiKey(provider);

    let annotated = 0;
    const batchSize = 4;
    for (let start = 0; start < pack.items.length; start += batchSize) {
      const slice = pack.items.slice(start, start + batchSize);
      const userParts: Array<Record<string, unknown>> = [
        {
          type: 'text',
          text: JSON.stringify({
            pack: pack.name,
            stickers: slice.map((s, idx) => ({ id: idx + 1, name: s.name, keywords: s.originalTags })),
          }),
        },
      ];
      for (const item of slice) {
        const { buffer, mimeType } = this.readStickerBytes(item.id);
        const norm = await normalizeImageForModel(buffer, mimeType, { maxLongEdge: 512, gifTile: 160, gifFrames: 4 });
        if (norm.ok && norm.buffer) {
          userParts.push({
            type: 'image_url',
            image_url: { url: `data:${norm.mimeType || 'image/jpeg'};base64,${norm.buffer.toString('base64')}` },
          });
        }
      }
      const res = await this.fetchImpl(urls.chatCompletionsUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(urls.isOpenCode ? { 'x-opencode-session': 'qq-companion-market-annotate' } : {}),
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                '你是 QQ 商城表情包注解员。结合图片、原名与关键词，逐张概括画面语气、情绪标签与适用聊天场景。只输出 JSON：{"stickers":[{"id":1,"description":"简短画面与语气","tags":["标签"],"usage":"具体聊天用法"}]}。',
            },
            { role: 'user', content: userParts },
          ],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`视觉模型注解失败（HTTP ${res.status}）`);
      const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const content = String(body.choices?.[0]?.message?.content ?? '');
      const match = content.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(match ? match[0] : content) as { stickers?: Array<{ id?: number; description?: string; tags?: string[]; usage?: string }> };
      for (const note of parsed.stickers ?? []) {
        const target = typeof note.id === 'number' ? slice[note.id - 1] : undefined;
        if (!target) continue;
        if (typeof note.description === 'string' && note.description.trim()) target.desc = cleanText(note.description, 160);
        if (typeof note.usage === 'string' && note.usage.trim()) target.usage = cleanText(note.usage, 160);
        if (Array.isArray(note.tags) && note.tags.length) {
          target.tags = note.tags.map((t) => cleanText(t, 24)).filter(Boolean).slice(0, 5);
        }
        annotated += 1;
      }
    }
    this.save();
    return { annotated, total: pack.items.length };
  }
}
