// Dev-only endpoints behind the local /admin/blog/ editor.
// `apply: "serve"` means they only exist under `npm run dev`, never in the build.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";

const POSTS = path.resolve("src/content/blog");
const IMAGES = path.resolve("public/images/blog");
const IMAGE_URL = "/images/blog/";

const slugify = (s) =>
  s.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-$/, "");

function postFile(slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("That post has an unexpected file name.");
  return path.join(POSTS, `${slug}.md`);
}

// Reads simple `key: value` frontmatter, which is all a post needs.
function parse(raw) {
  const m = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const data = {};
  for (const line of (m ? m[1] : "").split(/\r?\n/)) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (!kv) continue;
    try { data[kv[1]] = JSON.parse(kv[2]); }
    catch { data[kv[1]] = kv[2].replace(/^'(.*)'$/, "$1").replace(/''/g, "'"); }
  }
  return { ...data, body: raw.slice(m ? m[0].length : 0).trim() };
}

async function list() {
  const files = (await fs.readdir(POSTS).catch(() => [])).filter((f) => f.endsWith(".md"));
  const posts = await Promise.all(files.map(async (f) => ({ ...parse(await fs.readFile(path.join(POSTS, f), "utf8")), slug: f.slice(0, -3) })));
  return posts.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

// Shrinks any photo to a web-sized webp and returns its public URL.
async function image({ data }) {
  const out = await sharp(Buffer.from(String(data).split(",").pop(), "base64"))
    .rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  const name = createHash("sha256").update(out).digest("hex").slice(0, 16) + ".webp";
  await fs.mkdir(IMAGES, { recursive: true });
  await fs.writeFile(path.join(IMAGES, name), out);
  return { url: IMAGE_URL + name };
}

async function save(p) {
  const title = String(p.title || "").trim();
  const description = String(p.description || "").trim();
  if (!title || !description) throw new Error("A post needs a title and a summary.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date)) throw new Error("A post needs a date.");
  const slug = p.slug || slugify(title);
  if (!slug) throw new Error("The title needs at least one letter or number.");
  const front = [
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `date: ${p.date}`,
    ...(p.cover ? [`cover: ${JSON.stringify(String(p.cover))}`] : []),
    `draft: ${Boolean(p.draft)}`,
  ];
  await fs.mkdir(POSTS, { recursive: true });
  try {
    // New posts use "wx" so they can never overwrite an existing one.
    await fs.writeFile(postFile(slug), `---\n${front.join("\n")}\n---\n\n${String(p.body || "").trim()}\n`, { flag: p.slug ? "w" : "wx" });
  } catch (e) {
    if (e.code === "EEXIST") throw new Error("There's already a post with that title.");
    throw e;
  }
  return { slug };
}

async function remove({ slug }) {
  await fs.unlink(postFile(slug));
  return {};
}

const routes = { "GET list": list, "POST save": save, "POST image": image, "POST delete": remove };

export const blogWriter = {
  name: "eddy-blog-writer",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const url = (req.url || "").split("?")[0];
      // Vite takes a moment to notice new files in /public, so serve post images directly.
      if (/^\/images\/blog\/[a-f0-9]+\.webp$/.test(url)) {
        const file = await fs.readFile(path.join(IMAGES, path.basename(url))).catch(() => null);
        if (!file) return next();
        res.setHeader("Content-Type", "image/webp");
        return res.end(file);
      }
      if (!url.startsWith("/__blog/")) return next();
      const reply = (status, value) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(value));
      };
      const route = routes[`${req.method} ${url.slice(8)}`];
      if (!route) return reply(404, { error: "Not found" });
      // Stop other websites open in the browser from writing files here.
      if (req.method === "POST" && req.headers.origin !== `http://${req.headers.host}`) return reply(403, { error: "Forbidden" });
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        reply(200, await route(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}));
      } catch (e) {
        reply(400, { error: e.message });
      }
    });
  },
};
