import axios from 'axios';
import { parse } from 'node-html-parser';
import { Job } from '../types/job';
import { isPMRole } from '../utils/filterPM';
import { isUSOrRemote } from '../utils/filterUS';
import { htmlToText } from '../utils/htmlToText';
import { daysSince, trimAtBoundary } from '../utils/normalizeJob';

// a16z speedrun talent network job board — https://speedrun-talent-network.com/jobs
// scope=everywhere covers every tier: speedrun cohort, a16z portfolio, and the wider market.
const BASE = 'https://speedrun-talent-network.com';
const LIST_PARAMS = 'fn=product,design&scope=everywhere&posted=30d';
const MAX_PAGES = 40; // 50 jobs/page
const PAGE_CONCURRENCY = 4;
const DETAIL_CONCURRENCY = 6;
const MAX_DETAILS = 800;
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; ProductJobs/1.0)' };

interface SpeedrunJob {
  id: string;
  title: string;
  company_key: string;
  location: string | null;
  workplace_type: string | null;
  is_remote: number;
  comp_min: number | null;
  comp_max: number | null;
  comp_currency: string | null;
  comp_period: string | null;
  published_at: string;
  tier: string;
  path: string;
}

interface SpeedrunListResponse {
  jobs: SpeedrunJob[];
  total: number;
  has_more: boolean;
}

interface Detail {
  descriptionHtml: string | null;
  applyUrl: string | null;
}

async function fetchPage(page: number): Promise<SpeedrunListResponse | null> {
  try {
    const res = await axios.get<SpeedrunListResponse>(
      `${BASE}/api/jobs?${LIST_PARAMS}&page=${page}`,
      { timeout: 15000, headers: HEADERS }
    );
    return res.data;
  } catch {
    return null;
  }
}

async function fetchDetail(path: string): Promise<Detail> {
  try {
    const res = await axios.get<string>(`${BASE}${path}`, {
      timeout: 15000,
      headers: HEADERS,
      responseType: 'text',
    });
    const html = res.data;

    let descriptionHtml: string | null = null;
    const ldBlocks = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
    for (const m of ldBlocks) {
      try {
        const data = JSON.parse(m[1]);
        if (data?.['@type'] === 'JobPosting') {
          descriptionHtml = data.description ?? null;
          break;
        }
      } catch {
        // ignore malformed block
      }
    }

    // Some pages omit the JobPosting JSON-LD; fall back to the rendered description block
    if (!descriptionHtml) {
      const descEl = parse(html).querySelector('.rvj-desc');
      if (descEl) descriptionHtml = descEl.innerHTML;
    }

    // Original ATS link lives in the MirrorApplyGate island props
    const applyMatch = html.match(/&quot;applyUrl&quot;:\[0,&quot;(https?:[^&]+?)&quot;\]/);
    const applyUrl = applyMatch ? applyMatch[1].replace(/&amp;/g, '&') : null;

    return { descriptionHtml, applyUrl };
  } catch {
    return { descriptionHtml: null, applyUrl: null };
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

function formatSalary(j: SpeedrunJob) {
  const currency = j.comp_currency ?? 'USD';
  const period = (j.comp_period ?? 'year').toLowerCase();
  const annual = !/hour|month|week|day/.test(period);
  const min = j.comp_min && j.comp_min >= 30000 ? j.comp_min : null;
  const max = j.comp_max && j.comp_max >= 30000 ? j.comp_max : null;
  if (currency !== 'USD' || !annual || (!min && !max)) {
    return { salaryRaw: null, salaryMin: null, salaryMax: null };
  }
  const salaryRaw = min && max
    ? `$${min.toLocaleString()} – $${max.toLocaleString()}`
    : min ? `$${min.toLocaleString()}+` : `up to $${max!.toLocaleString()}`;
  return { salaryRaw, salaryMin: min, salaryMax: max };
}

export async function speedrunScraper(): Promise<Job[]> {
  try {
    const first = await fetchPage(0);
    if (!first) return [];

    const totalPages = Math.min(MAX_PAGES, Math.ceil(first.total / 50));
    const rest = await mapLimit(
      Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 1),
      PAGE_CONCURRENCY,
      fetchPage
    );
    const listed = [first, ...rest].flatMap(r => r?.jobs ?? []);

    // Build base jobs, then filter to product roles + US/remote before fetching details
    const base: Array<{ job: Job; path: string }> = [];
    const seen = new Set<string>();
    for (const j of listed) {
      if (seen.has(j.id)) continue;
      seen.add(j.id);
      // Skip the site's scraper-honeypot postings (disallowed in robots.txt)
      if (/-ad00000$/.test(j.path)) continue;
      if (!isPMRole(j.title)) continue;

      const isRemote = j.is_remote === 1 || j.workplace_type === 'Remote';
      const job: Job = {
        id: `speedrun-${j.id}`,
        atsSource: 'speedrun',
        title: j.title.trim(),
        company: j.company_key,
        location: j.location || (isRemote ? 'Remote' : 'Not specified'),
        isRemote,
        postedAt: new Date(j.published_at).toISOString(),
        daysSincePosted: daysSince(j.published_at),
        ...formatSalary(j),
        applyUrl: `${BASE}${j.path}`,
        industry: null,
        companyDescription: null,
        descriptionText: null,
        requirements: null,
      };
      if (!isUSOrRemote(job)) continue;
      base.push({ job, path: j.path });
    }

    const details = await mapLimit(base.slice(0, MAX_DETAILS), DETAIL_CONCURRENCY, b => fetchDetail(b.path));

    return base.map(({ job }, i) => {
      const d = details[i];
      if (!d) return job;
      const descText = d.descriptionHtml ? htmlToText(d.descriptionHtml) : null;
      const reqMatch = descText?.match(
        /(?:requirements?|qualifications?|what you.ll need|what we.re looking for)[:\s]+([\s\S]{50,1200}?)(?:\n\n|$)/i
      );
      return {
        ...job,
        applyUrl: d.applyUrl ?? job.applyUrl,
        descriptionText: descText ? trimAtBoundary(descText, 3000) : null,
        requirements: reqMatch ? trimAtBoundary(reqMatch[1].trim(), 1200) : null,
      };
    });
  } catch {
    return [];
  }
}
