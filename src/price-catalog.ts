import type { PGlite } from "@electric-sql/pglite";

export type CatalogPrice = { degree: string; base_price: number };
export type CatalogService = {
  service: string;
  standard_days: number;
  rush_days: number;
  rush_surcharge: number;
  version: number;
  base_prices: CatalogPrice[];
};

export const SERVICE_LABELS: Record<string, string> = {
  "thesis-proposal-writing": "نگارش پروپوزال پایان‌نامه",
  "research-project-proposal-writing": "نگارش پروپوزال طرح تحقیقاتی",
  "proposal-editing": "ویرایش پروپوزال نوشته شده",
  "thesis-writing": "نگارش پایان‌نامه",
  "thesis-editing": "ویرایش پایان‌نامه نوشته شده",
  "article-writing": "نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی",
};

export const DEGREE_LABELS: Record<string, string> = {
  "دکتری فوق تخصصی بالینی": "دکتری فوق تخصصی بالینی",
  "دکتری تخصصی بالینی": "دکتری تخصصی بالینی",
  "دکتری حرفه‌ای": "دکتری حرفه‌ای",
  PhD: "PhD",
  "کارشناسی ارشد": "کارشناسی ارشد",
};

export const STUDY_TYPES = [
  "مشاهده‌ای",
  "گزارش مورد (Case Report)",
  "مجموعه موارد (Case Series)",
  "مقطعی (Cross-sectional)",
  "مورد-شاهدی (Case-control)",
  "هم‌گروهی (Cohort)",
  "آزمایشگاهی و پیش‌بالینی",
  "مداخله‌ای",
  "مروری",
  "نوع مطالعه را نمی‌دانم",
] as const;

type Seed = {
  service: string;
  standardDays: number;
  rushDays: number;
  rushSurcharge: number;
  prices: [string, number][];
};

const DEGREES = [
  "دکتری فوق تخصصی بالینی",
  "دکتری تخصصی بالینی",
  "دکتری حرفه‌ای",
  "PhD",
  "کارشناسی ارشد",
];

const SEEDS: Seed[] = [
  {
    service: "thesis-proposal-writing",
    standardDays: 7,
    rushDays: 3,
    rushSurcharge: 150,
    prices: [
      [DEGREES[0], 1000],
      [DEGREES[1], 900],
      [DEGREES[2], 800],
      [DEGREES[3], 800],
      [DEGREES[4], 700],
    ],
  },
  {
    service: "research-project-proposal-writing",
    standardDays: 7,
    rushDays: 3,
    rushSurcharge: 150,
    prices: [["all", 800]],
  },
  {
    service: "proposal-editing",
    standardDays: 7,
    rushDays: 3,
    rushSurcharge: 150,
    prices: [["all", 800]],
  },
  {
    service: "thesis-writing",
    standardDays: 21,
    rushDays: 7,
    rushSurcharge: 800,
    prices: [
      [DEGREES[0], 3250],
      [DEGREES[1], 3000],
      [DEGREES[2], 2800],
      [DEGREES[3], 2800],
      [DEGREES[4], 2500],
    ],
  },
  {
    service: "thesis-editing",
    standardDays: 7,
    rushDays: 3,
    rushSurcharge: 150,
    prices: [["all", 800]],
  },
  {
    service: "article-writing",
    standardDays: 7,
    rushDays: 3,
    rushSurcharge: 150,
    prices: [["all", 800]],
  },
];

const SCHEMA = `
  create table if not exists catalog_services (
    service text primary key,
    position integer not null,
    standard_days integer not null,
    rush_days integer not null,
    rush_surcharge integer not null,
    version integer not null default 1
  );
  create table if not exists catalog_prices (
    service text not null references catalog_services(service),
    degree text not null,
    position integer not null,
    base_price integer not null,
    primary key (service, degree)
  );
  create table if not exists audit_entries (
    id serial primary key,
    manager text not null,
    role text not null,
    target text not null,
    reason text not null,
    created_at timestamptz not null default now()
  );
`;

const ready = new WeakMap<PGlite, Promise<void>>();

const seed = async (database: PGlite): Promise<void> => {
  await database.exec(SCHEMA);
  for (const [serviceIndex, entry] of SEEDS.entries()) {
    await database.query(
      "insert into catalog_services (service, position, standard_days, rush_days, rush_surcharge, version) values ($1, $2, $3, $4, $5, 1) on conflict (service) do nothing",
      [entry.service, serviceIndex, entry.standardDays, entry.rushDays, entry.rushSurcharge],
    );
    for (const [priceIndex, [degree, basePrice]] of entry.prices.entries()) {
      await database.query(
        "insert into catalog_prices (service, degree, position, base_price) values ($1, $2, $3, $4) on conflict (service, degree) do nothing",
        [entry.service, degree, priceIndex, basePrice],
      );
    }
  }
};

export function ensurePriceCatalog(database: PGlite): Promise<void> {
  let promise = ready.get(database);
  if (!promise) {
    promise = seed(database);
    ready.set(database, promise);
  }
  return promise;
}

export async function readCatalog(database: PGlite): Promise<CatalogService[]> {
  await ensurePriceCatalog(database);
  const serviceRows = await database.query<{
    service: string;
    standard_days: number;
    rush_days: number;
    rush_surcharge: number;
    version: number;
  }>(
    "select service, standard_days, rush_days, rush_surcharge, version from catalog_services order by position",
  );
  const priceRows = await database.query<{
    service: string;
    degree: string;
    base_price: number;
  }>("select service, degree, base_price from catalog_prices order by service, position");
  return serviceRows.rows.map((row) => ({
    service: row.service,
    standard_days: Number(row.standard_days),
    rush_days: Number(row.rush_days),
    rush_surcharge: Number(row.rush_surcharge),
    version: Number(row.version),
    base_prices: priceRows.rows
      .filter((price) => price.service === row.service)
      .map((price) => ({ degree: price.degree, base_price: Number(price.base_price) })),
  }));
}
