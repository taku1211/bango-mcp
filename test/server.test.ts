import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { BangoClient } from "../src/client.js";
import { parseDate, parseIdentifier, parseRegistrationNumber } from "../src/normalize.js";
import { toPrefectureCode } from "../src/prefectures.js";
import { createServer, ExportProvenanceStore } from "../src/server.js";

type Route = (url: URL, init: RequestInit) => { status: number; body: unknown };

function fakeFetch(route: Route, calls: Array<{ url: URL; init: RequestInit }> = []): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const { status, body } = route(url, init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

async function connect(
  route: Route,
  opts: { apiKey?: string | null; calls?: Array<{ url: URL; init: RequestInit }>; exportProvenance?: ExportProvenanceStore } = {},
) {
  const apiKey = opts.apiKey === null ? undefined : (opts.apiKey ?? "test-key");
  const bango = new BangoClient({ apiKey, fetchImpl: fakeFetch(route, opts.calls) });
  const server = createServer({ client: bango, batchPollMs: 1, batchWaitMs: 50, exportProvenance: opts.exportProvenance });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const env = (object: string, data: unknown, extra: Record<string, unknown> = {}) => ({ object, data, ...extra });

const invoiceToyota = {
  registration_number: "T1180301018771",
  found: true,
  registered: true,
  valid: true,
  registration_date: "2023-10-01",
  cancel_date: null,
  expire_date: null,
  country: "domestic",
};

describe("normalize", () => {
  it("parses identifiers with hyphens and full-width digits", () => {
    expect(parseIdentifier("T1-1803-0101-8771")).toEqual({ kind: "registration_number", value: "T1180301018771" });
    expect(parseIdentifier("１１８０３０１０１８７７１")).toEqual({ kind: "corporate_number", value: "1180301018771" });
    expect(parseIdentifier("t1180301018771")).toEqual({ kind: "registration_number", value: "T1180301018771" });
    expect(parseIdentifier("12345")).toBeNull();
    expect(parseRegistrationNumber("1180301018771")).toBe("T1180301018771");
  });
  it("parses dates", () => {
    expect(parseDate("2024/10/1")).toBe("2024-10-01");
    expect(parseDate("2024年10月1日")).toBe("2024-10-01");
    expect(parseDate("2024-02-30")).toBeNull();
  });
  it("parses prefectures", () => {
    expect(toPrefectureCode("大阪")).toBe("27");
    expect(toPrefectureCode("東京都")).toBe("13");
    expect(toPrefectureCode("北海道")).toBe("01");
    expect(toPrefectureCode("osaka")).toBe("27");
    expect(toPrefectureCode("13")).toBe("13");
    expect(toPrefectureCode("9")).toBe("09");
    expect(toPrefectureCode("火星")).toBeNull();
  });
});

describe("tools", () => {
  it("lists the tools with annotations; only the CSV export is not read-only", async () => {
    const client = await connect(() => ({ status: 500, body: {} }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "bango_check_invoice",
      "bango_count_companies",
      "bango_export_companies_csv",
      "bango_find_company",
      "bango_get_company",
      "bango_list_companies",
      "bango_match_companies",
    ]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(t.name !== "bango_export_companies_csv");
      expect(t.description?.length ?? 0).toBeGreaterThan(100);
    }
  });

  it("bango_find_company maps prefecture and returns candidates with a hint", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(
      () => ({
        status: 200,
        body: env(
          "list",
          [
            { corporate_number: "1180301018771", name: "トヨタ自動車株式会社", name_kana: "トヨタジドウシャ", prefecture_code: "23", city_code: "23211", score: 0.9 },
            { corporate_number: "1430005009042", name: "トヨタ自動車北海道労働組合", name_kana: null, prefecture_code: "01", city_code: "01213", score: 0.8 },
          ],
          { has_more: true },
        ),
      }),
      { calls },
    );
    const res = await client.callTool({ name: "bango_find_company", arguments: { company_name: "トヨタ自動車", prefecture: "愛知" } });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as any;
    expect(sc.candidates[0]).toMatchObject({ corporate_number: "1180301018771", prefecture: "愛知県" });
    expect(sc.hint).toContain("複数");
    expect(calls[0].url.pathname).toBe("/v1/companies/search");
    expect(calls[0].url.searchParams.get("prefecture_code")).toBe("23");
    expect(calls[0].url.searchParams.get("limit")).toBe("5");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("test-key");
    expect(headers["user-agent"]).toMatch(/^bango-mcp\//);
  });

  it("bango_find_company rejects an unknown prefecture without calling the API", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: env("list", []) }), { calls });
    const res = await client.callTool({ name: "bango_find_company", arguments: { company_name: "x", prefecture: "火星" } });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("bango_get_company routes corporate numbers and T-numbers", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(
      (url) => {
        if (url.pathname.startsWith("/v1/companies/")) {
          return {
            status: 200,
            body: env("company", {
              corporate_number: "1180301018771",
              name: "トヨタ自動車株式会社",
              name_kana: "トヨタジドウシャ",
              name_en: null,
              kind: "株式会社",
              active: true,
              closure: null,
              address: { full: "愛知県豊田市トヨタ町１番地", post_code: "4710826", prefecture: "愛知県", prefecture_code: "23", city: "豊田市" },
              invoice: invoiceToyota,
              updated_at: "2019-04-23",
            }),
          };
        }
        return {
          status: 200,
          body: env("invoice_issuer", {
            corporate_number: null,
            name: "山田太郎",
            name_kana: null,
            name_en: null,
            trade_name: "山田商店",
            popular_name: null,
            kind: "individual",
            active: true,
            address: null,
            invoice: { ...invoiceToyota, registration_number: "T9000000000001", valid: false, cancel_date: "2025-01-01" },
            updated_at: "2025-01-02",
          }),
        };
      },
      { calls },
    );
    const a = await client.callTool({ name: "bango_get_company", arguments: { number: "1180301018771" } });
    expect((a.structuredContent as any).invoice.status).toBe("有効");
    expect((a.structuredContent as any).status).toBe("存続");
    expect((a.structuredContent as any).source).toContain("国税庁によって保証されたものではありません");

    const b = await client.callTool({ name: "bango_get_company", arguments: { number: "T9-0000-0000-0001" } });
    expect((b.structuredContent as any).issuer_type).toBe("個人事業主");
    expect((b.structuredContent as any).invoice.status).toBe("登録取消");
    expect(calls[1].url.pathname).toBe("/v1/invoice/T9000000000001");

    const c = await client.callTool({ name: "bango_get_company", arguments: { number: "トヨタ" } });
    expect(c.isError).toBe(true);
    expect((c.content as any)[0].text).toContain("bango_find_company");
  });

  it("bango_check_invoice reports per-item results including not found and bad format", async () => {
    const client = await connect((url) => {
      if (url.pathname === "/v1/invoice/T1180301018771/valid") {
        expect(url.searchParams.get("date")).toBe("2024-10-01");
        return { status: 200, body: env("invoice_validity", { registration_number: "T1180301018771", date: "2024-10-01", valid: true, registration_date: "2023-10-01", cancel_date: null, expire_date: null }) };
      }
      return { status: 404, body: { status: 404, code: "NOT_FOUND", detail: null } };
    });
    const res = await client.callTool({
      name: "bango_check_invoice",
      arguments: { registration_numbers: ["T1180301018771", "T0000000000000", "abc"], date: "2024/10/1" },
    });
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.valid_count).toBe(1);
    expect(sc.results.map((r: any) => r.status)).toEqual(["有効", "登録が見つからない", "番号の形式が不正"]);
  });

  it("bango_match_companies submits, polls and returns rows", async () => {
    let polls = 0;
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(
      (url, init) => {
        if (url.pathname === "/v1/batch/match") {
          const body = JSON.parse(String(init.body));
          expect(body.companies).toEqual([{ name: "サンプル商事" }, { name: "テスト工業", prefecture_code: "27" }]);
          return { status: 202, body: env("batch_job", { job_id: "job1", status: "queued" }) };
        }
        if (url.pathname === "/v1/batch/job1") {
          polls++;
          return {
            status: 200,
            body: env("batch_job", polls < 2
              ? { job_id: "job1", status: "processing", progress: { done: 0, total: 2 }, summary: null, error: null }
              : { job_id: "job1", status: "completed", progress: { done: 2, total: 2 }, summary: { confident: 1, review: 1, unmatched: 0 }, error: null }),
          };
        }
        return {
          status: 200,
          body: env("list", [
            { row_index: 2, input_name: "テスト工業", prefecture_code: "27", confidence: "review", matched_corporate_number: null, score: 0.6, candidates: [
              { corporate_number: "2222222222222", name: "テスト工業株式会社", name_kana: null, score: 0.6 },
              { corporate_number: "3333333333333", name: "テスト工業有限会社", name_kana: null, score: 0.58 },
            ] },
            { row_index: 1, input_name: "サンプル商事", prefecture_code: null, confidence: "confident", matched_corporate_number: "1111111111111", score: 0.97, candidates: [
              { corporate_number: "1111111111111", name: "株式会社サンプル商事", name_kana: null, score: 0.97 },
            ] },
          ], { has_more: false }),
        };
      },
      { calls },
    );
    const res = await client.callTool({
      name: "bango_match_companies",
      arguments: { companies: ["サンプル商事", { name: "テスト工業", prefecture: "大阪" }] },
    });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as any;
    expect(sc.results[0]).toMatchObject({ row: 1, confidence: "confident", matched_name: "株式会社サンプル商事" });
    expect(sc.results[1].candidates).toHaveLength(2);
    const submit = calls.find((c) => c.url.pathname === "/v1/batch/match")!;
    expect((submit.init.headers as Record<string, string>)["Idempotency-Key"]).toBeTruthy();
  });

  it("bango_match_companies returns job_id when still processing", async () => {
    const client = await connect(() => ({
      status: 200,
      body: env("batch_job", { job_id: "job2", status: "processing", progress: { done: 1, total: 50 }, summary: null, error: null }),
    }));
    const res = await client.callTool({ name: "bango_match_companies", arguments: { job_id: "job2" } });
    const sc = res.structuredContent as any;
    expect(sc.status).toBe("processing");
    expect(sc.hint).toContain("job_id");
  });

  it("explains how to get an API key when it is missing", async () => {
    const client = await connect(() => ({ status: 200, body: {} }), { apiKey: null });
    const res = await client.callTool({ name: "bango_get_company", arguments: { number: "1180301018771" } });
    expect(res.isError).toBe(true);
    expect((res.content as any)[0].text).toContain("https://bango-api.jp/signup");
  });

  it("turns quota errors into actionable messages", async () => {
    const client = await connect(() => ({ status: 429, body: { status: 429, code: "QUOTA_EXCEEDED", limit_scope: "api_requests", retry_after: 3600 } }));
    const res = await client.callTool({ name: "bango_find_company", arguments: { company_name: "サンプル" } });
    expect(res.isError).toBe(true);
    expect((res.content as any)[0].text).toContain("今月の利用上限");
  });

describe("bango_list_companies", () => {
  const profile = (n: string, extra: Record<string, unknown> = {}) => ({
    object: "company_profile",
    corporate_number: n,
    name: `株式会社サンプル${n.slice(-1)}`,
    prefecture_code: "27",
    city_code: "27127",
    post_code: "5300001",
    address: { prefecture: "大阪府", city: "大阪市北区", street: "梅田1-1" },
    web: {
      url: "https://example.co.jp/",
      status: "verified",
      evidence: ["footer_copyright"],
      source: "common_crawl:CC-MAIN-2026-43",
      observed_at: "2026-10-20T00:00:00Z",
    },
    industry: {
      major: "建設",
      minor: "工務店",
      basis: "site_llm",
      source: "industry_llm:2026-11-20",
      jsic: { major: "D", major_name: "建設業", code: "06", name: "総合工事業" },
      classified_at: "2026-11-20T00:00:00Z",
    },
    ...extra,
  });
  const listBody = (data: unknown[], next: string | null, remaining: number | null) => ({
    object: "list",
    item: "company_profile",
    data,
    has_more: next !== null,
    next_cursor: next,
    limit: 20,
    links: { next: null },
    meta: {
      quota: {
        api_requests: null,
        batch_rows: null,
        profile_rows: remaining === null ? null : { unlimited: false, limit: 500, remaining },
      },
    },
  });

  it("maps a designated city name, industry and website filter to the range search", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000001")], "1000000000001", 412) }), { calls });

    const result = await client.callTool({
      name: "bango_list_companies",
      arguments: { prefecture: "大阪", city: "大阪市", industry: "建設", has_website: true, verified_only: true, limit: 50 },
    });

    expect(result.isError).toBeFalsy();
    const url = calls[0].url;
    expect(url.pathname).toBe("/v1/companies/profiles");
    expect(url.searchParams.get("prefecture_code")).toBe("27");
    expect(url.searchParams.get("city_code")).toBe("27100");
    expect(url.searchParams.get("industry_major")).toBe("建設");
    expect(url.searchParams.get("has_website")).toBe("true");
    expect(url.searchParams.get("web_status")).toBe("verified");
    expect(url.searchParams.get("limit")).toBe("50");
    const out = result.structuredContent as Record<string, any>;
    expect(out.companies[0]).toMatchObject({
      corporate_number: "1000000000001",
      prefecture: "大阪府",
      city: "大阪市北区",
      website: { url: "https://example.co.jp/", status: "verified", source: "common_crawl:CC-MAIN-2026-43" },
      industry: { major: "建設", minor: "工務店", jsic_code: "06", jsic_name: "総合工事業" },
    });
    expect(out.next_cursor).toBe("1000000000001");
    expect(out.remaining_this_month).toBe(412);
    expect(out.hint).toContain("cursor");
    expect(out.source_notice).toContain("出典");
  });

  it("passes contact fields through as returned (Free gets presence only)", async () => {
    const contact = {
      has_phone: true, has_contact_form: false, phone: null, form_url: null, source: null,
      provenance: { phone: null, fax: null, form: null },
    };
    const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000002", { contact })], null, 10) }));

    const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27" } });

    const out = result.structuredContent as Record<string, any>;
    expect(out.companies[0].contact).toEqual(contact);
    expect(out.next_cursor).toBeNull();
  });

  it("returns CSV text when asked", async () => {
    const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000003")], null, 5) }));

    const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "大阪府", format: "csv" } });

    const out = result.structuredContent as Record<string, any>;
    const lines = String(out.csv).split("\r\n");
    expect(lines[0]).toContain("法人番号,法人名");
    expect(lines[1]).toContain("1000000000003");
    expect(lines[1]).toContain("https://example.co.jp/");
  });

  it("uses the same CSV columns as the API export, including FAX", async () => {
    const contact = {
      has_phone: true, has_contact_form: true, has_fax: true,
      phone: { number: "0661234567" }, form_url: "https://example.co.jp/contact", fax: { number: "0661234568" }, source: "company_site",
    };
    const extra = {
      contact,
      established: { year_month: "2018-04" },
      insured_employees: { count: 12, band: "10-19", source: "gbizinfo" },
    };
    const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000004", extra)], null, 5) }));

    const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "大阪府", format: "csv" } });

    const out = result.structuredContent as Record<string, any>;
    const [header, row] = String(out.csv).split("\r\n").map((l) => l.split(","));
    expect(header.slice(16)).toEqual([
      "電話番号あり", "問い合わせフォームあり", "電話番号", "問い合わせフォームURL", "FAX番号あり", "FAX番号", "連絡先の出典",
      "設立年月(推定)", "被保険者数(厚生年金)", "被保険者数の規模帯", "被保険者数の出典",
    ]);
    expect(row.slice(16)).toEqual([
      "あり", "あり", "0661234567", "https://example.co.jp/contact", "あり", "0661234568", "company_site",
      "2018-04", "12", "10-19", "gbizinfo",
    ]);
  });

  describe("columns and csv_only (#951)", () => {
    const contact = {
      has_phone: true, has_contact_form: true, has_fax: false, detail_available: true,
      phone: { number: "0661234567", type: "fixed", source_url: "https://example.co.jp/company/" },
      form_url: "https://example.co.jp/contact", fax: null,
      source: "site_crawl:2026-11-22", observed_at: "2026-11-22T00:00:00.000Z",
      provenance: { phone: { source: null, observed_at: null, source_url: "https://example.co.jp/company/" }, fax: null, form: null },
    };
    const six = ["corporate_number", "name", "address", "website_url", "phone", "phone_source_url"];

    it("returns only the requested columns as flat rows, in order, with one API call and the same paging", async () => {
      const calls: Array<{ url: URL; init: RequestInit }> = [];
      const client = await connect(
        () => ({ status: 200, body: listBody([profile("1000000000005", { contact })], "1000000000005", 400) }),
        { calls },
      );

      const result = await client.callTool({
        name: "bango_list_companies",
        arguments: { prefecture: "大阪府", industry: "建設", has_website: true, has_phone: true, order: "corporate_number", limit: 100, columns: six },
      });

      expect(result.isError).toBeFalsy();
      expect(calls).toHaveLength(1);
      const q = calls[0].url.searchParams;
      expect(calls[0].url.pathname).toBe("/v1/companies/profiles");
      expect(q.get("limit")).toBe("100");
      expect(q.get("order")).toBe("corporate_number");
      expect(q.has("columns")).toBe(false); // 列の選択は MCP の中だけ。API の枠の数え方は変えない
      const out = result.structuredContent as Record<string, any>;
      expect(out.companies).toEqual([
        {
          corporate_number: "1000000000005",
          name: "株式会社サンプル5",
          address: "大阪府大阪市北区梅田1-1",
          website_url: "https://example.co.jp/",
          phone: "0661234567",
          phone_source_url: "https://example.co.jp/company/",
        },
      ]);
      expect(Object.keys(out.companies[0])).toEqual(six);
      expect(out.query.columns).toEqual(six);
      expect(out.next_cursor).toBe("1000000000005");
      expect(out.remaining_this_month).toBe(400);
      expect(out.scope).toContain("存続中の法人だけ");
    });

    it("returns only the CSV for csv_only, with Japanese headers for the chosen columns", async () => {
      const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000006", { contact })], null, 5) }));

      const result = await client.callTool({
        name: "bango_list_companies",
        arguments: { prefecture: "大阪府", columns: six, format: "csv_only" },
      });

      const out = result.structuredContent as Record<string, any>;
      expect(out.companies).toBeUndefined();
      expect(out.returned).toBe(1);
      expect(out.csv).toBe(
        "法人番号,法人名,本店所在地,公式サイトURL,電話番号,電話番号の掲載ページ\r\n" +
          "1000000000006,株式会社サンプル6,大阪府大阪市北区梅田1-1,https://example.co.jp/,0661234567,https://example.co.jp/company/\r\n",
      );
    });

    it("keeps the full API-compatible CSV for csv_only without columns", async () => {
      const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000007")], null, 5) }));

      const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "大阪府", format: "csv_only" } });

      const out = result.structuredContent as Record<string, any>;
      expect(out.companies).toBeUndefined();
      expect(String(out.csv).split("\r\n")[0]).toContain("法人番号,法人名,都道府県,市区町村,番地,郵便番号,公式サイトURL");
    });

    it("leaves unknown values empty instead of borrowing them from other fields", async () => {
      const noPhone = { ...contact, has_phone: false, phone: null, provenance: { phone: null, fax: null, form: null } };
      const client = await connect(() => ({
        status: 200,
        body: listBody([profile("1000000000008", { contact: noPhone, web: null, address: { prefecture: "大阪府", city: null, street: null } })], null, 5),
      }));

      const result = await client.callTool({
        name: "bango_list_companies",
        arguments: { prefecture: "大阪府", columns: ["address", "website_url", "website_source", "phone", "phone_source_url", "phone_observed_at", "contact_observed_at"] },
      });

      const row = (result.structuredContent as Record<string, any>).companies[0];
      // 電話の観測日は電話の来歴だけから取る（連絡先全体の観測日 contact_observed_at で埋めない）。
      expect(row).toEqual({
        address: "大阪府",
        website_url: null,
        website_source: null,
        phone: null,
        phone_source_url: null,
        phone_observed_at: null,
        contact_observed_at: "2026-11-22",
      });
    });

    it("drops duplicate columns and rejects unknown ones without calling the API", async () => {
      const calls: Array<{ url: URL; init: RequestInit }> = [];
      const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000009")], null, 5) }), { calls });

      const dup = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27", columns: ["name", "name", "corporate_number"] } });
      expect(Object.keys((dup.structuredContent as Record<string, any>).companies[0])).toEqual(["name", "corporate_number"]);

      const bad = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27", columns: ["phone_number"] } });
      expect(bad.isError).toBe(true);
      expect(calls).toHaveLength(1);
    });

    it("keeps the default rows unchanged when columns is not given", async () => {
      const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000010", { contact })], null, 5) }));

      const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27" } });

      const row = (result.structuredContent as Record<string, any>).companies[0];
      expect(row).toMatchObject({ corporate_number: "1000000000010", prefecture: "大阪府", website: { url: "https://example.co.jp/" } });
      expect(row.contact).toEqual(contact);
    });

    it("gives the same tool-choice rule in the instructions, every list tool description and the count hint (#951 review P2)", async () => {
      const client = await connect(() => ({ status: 200, body: listBody([], null, 5) }));
      const instructions = client.getInstructions() ?? "";
      const { tools } = await client.listTools();
      const desc = (name: string) => tools.find((t) => t.name === name)?.description ?? "";

      // 100社以下で列指定 → 一覧＋columns＋csv_only、それ以上やダウンロード → 書き出し、一覧に無い項目 → get_company
      expect(instructions).toContain("100社以下で列を指定した表・CSV");
      expect(instructions).toContain("100社を超えるCSVやダウンロードリンクが欲しいときは bango_export_companies_csv");
      expect(instructions).toContain("一覧に無い項目（インボイス登録状況など）が要る会社だけ bango_get_company");
      expect(instructions).toContain("確認し直さずにそのまま取ってかまいません");
      for (const name of ["bango_list_companies", "bango_count_companies", "bango_export_companies_csv"]) {
        expect(desc(name)).toMatch(/up to 100 companies with chosen columns/);
        expect(desc(name)).toMatch(/columns and format csv_only/);
      }
      expect(desc("bango_export_companies_csv")).toContain("more than 100 companies");
      expect(desc("bango_export_companies_csv")).toContain("use it as max_rows without asking again");
      expect(desc("bango_count_companies")).toContain("go ahead without asking again");
      // 欠損しうることを明記し、個別照会は禁止せず一覧に無い項目のときに使える
      expect(desc("bango_list_companies")).toContain("are null when Bango does not have or has not verified them");
      expect(desc("bango_list_companies")).toContain("use bango_get_company only for companies where a field the list does not have");
    });

    it("says in the scope that website and phone can be empty, and when get_company is still useful", async () => {
      const client = await connect(() => ({ status: 200, body: listBody([profile("1000000000011")], null, 5) }));

      const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27", format: "csv_only" } });

      const scope = String((result.structuredContent as Record<string, any>).scope);
      expect(scope).toContain("空（null）");
      expect(scope).toContain("一覧に無い項目");
    });

    it("makes a 100-company response far smaller with columns + csv_only, and writes the text without indentation", async () => {
      const data = Array.from({ length: 100 }, (_, i) => profile(String(1000000000100 + i), { contact }));
      const client = await connect(() => ({ status: 200, body: listBody(data, null, null) }));

      const full = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27", limit: 100 } });
      const slim = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27", limit: 100, columns: six, format: "csv_only" } });

      const text = (r: typeof full) => (r.content as Array<{ text: string }>)[0].text;
      expect(text(full)).not.toContain("\n  ");
      expect(text(slim).length * 4).toBeLessThan(text(full).length);
      expect(String((slim.structuredContent as Record<string, any>).csv).trimEnd().split("\r\n")).toHaveLength(101);
    });
  });

  it("requires an area or an industry without calling the API", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: listBody([], null, 5) }), { calls });

    const result = await client.callTool({ name: "bango_list_companies", arguments: { has_website: true } });

    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("rejects a city name it cannot map and asks for the 5-digit code", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: listBody([], null, 5) }), { calls });

    const result = await client.callTool({ name: "bango_list_companies", arguments: { city: "豊中市" } });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("5桁");
    expect(calls).toHaveLength(0);
  });

  it("explains the monthly company quota when it runs out", async () => {
    const client = await connect(() => ({
      status: 429,
      body: { status: 429, code: "QUOTA_EXCEEDED", limit_scope: "profile_rows", retry_after: 3600 },
    }));

    const result = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "27" } });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("社数");
  });
});
});

describe("list filters and order", () => {
  const emptyList = {
    object: "list",
    item: "company_profile",
    data: [],
    has_more: false,
    next_cursor: null,
    limit: 20,
    links: { next: null },
    meta: { quota: { api_requests: null, batch_rows: null, profile_rows: null } },
  };

  it("passes the new filters, 'without' flags and the order to the range search", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: emptyList }), { calls });
    const cursor = Buffer.from(JSON.stringify({ o: "name", k: "サンプル", n: "1000000000001" })).toString("base64url");

    const result = await client.callTool({
      name: "bango_list_companies",
      arguments: {
        prefecture: "大阪府",
        has_phone: false,
        has_contact_form: true,
        has_fax: false,
        insured_employees_min: 10,
        insured_employees_max: 29,
        established_from: "2023-11",
        web_verified_from: "2026-10-27",
        order: "name",
        cursor,
      },
    });

    expect(result.isError).toBeFalsy();
    const q = calls[0].url.searchParams;
    expect(q.get("has_phone")).toBe("false");
    expect(q.get("has_contact_form")).toBe("true");
    expect(q.get("has_fax")).toBe("false");
    expect(q.get("insured_employees_min")).toBe("10");
    expect(q.get("insured_employees_max")).toBe("29");
    expect(q.get("established_from")).toBe("2023-11");
    expect(q.get("web_verified_from")).toBe("2026-10-27");
    expect(q.get("order")).toBe("name");
    expect(q.get("cursor")).toBe(cursor);
    const out = result.structuredContent as Record<string, any>;
    expect(out.query).toMatchObject({ has_phone: false, has_fax: false, order: "name" });
  });

  it("selects companies without employee data or founded before the corporate number system", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: emptyList }), { calls });

    await client.callTool({
      name: "bango_list_companies",
      arguments: { prefecture: "27", has_insured_employees: false, established_known: false },
    });

    const q = calls[0].url.searchParams;
    expect(q.get("has_insured_employees")).toBe("false");
    expect(q.get("established_known")).toBe("false");
    // 並び順を指定しないときも、説明どおり会社を先に並べる（APIの既定は法人番号順なので明示して送る）
    expect(q.get("order")).toBe("companies_first");
  });

  it("keeps the order when exporting a CSV", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(
      (_url, init) =>
        init.method === "POST"
          ? { status: 202, body: env("company_profile_export", { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", status: "pending" }) }
          : {
              status: 200,
              body: env("company_profile_export", {
                id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                status: "succeeded",
                row_count: 5,
                contact_detail_included: true,
                stopped_reason: null,
                error_code: null,
                download_url: "https://api.example/x.csv",
              }),
            },
      { calls },
    );

    await client.callTool({
      name: "bango_export_companies_csv",
      arguments: { prefecture: "27", has_fax: true, order: "employees_desc", max_rows: 5 },
    });

    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      filters: { prefecture_code: "27", has_fax: "true", order: "employees_desc" },
      max_rows: 5,
    });
  });

  it("rejects a malformed founding month before calling the API", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: emptyList }), { calls });
    const result = await client.callTool({
      name: "bango_list_companies",
      arguments: { prefecture: "27", established_from: "2023/11" },
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("bango_count_companies", () => {
  it("counts for free with the same filters and points to the next step", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(
      () => ({
        status: 200,
        body: env(
          "company_profile_count",
          {
            total: 1200,
            with_website: 1200,
            with_phone: 900,
            with_contact_form: 1200,
            by_industry_major: [{ industry_major: "建設", count: 300 }],
            excluded: 0,
            already_delivered_this_month: 100,
            quota_needed: 1100,
          },
          { meta: { quota: { profile_rows: { unlimited: false, limit: 500, remaining: 400 } } } },
        ),
      }),
      { calls },
    );

    const result = await client.callTool({
      name: "bango_count_companies",
      arguments: { prefecture: "大阪", city: "大阪市", has_contact_form: true },
    });

    expect(result.isError).toBeFalsy();
    const url = calls[0].url;
    expect(url.pathname).toBe("/v1/companies/profiles/count");
    expect(url.searchParams.get("city_code")).toBe("27100");
    expect(url.searchParams.get("has_contact_form")).toBe("true");
    expect(url.searchParams.has("limit")).toBe(false);
    const out = result.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ total: 1200, already_delivered_this_month: 100, remaining_this_month: 400 });
    expect(out.hint).toContain("今月の残り枠は 400 社");
    // 社数を指定済みで残り枠に収まるなら確かめ直さない（#951 レビュー P2）
    expect(out.hint).toContain("社数を指定済みでその数が残り枠以内ならそのまま進め");
    expect(out.hint).toContain("columns と format: csv_only");
  });

  it("asks for an area or industry instead of calling the API", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const client = await connect(() => ({ status: 200, body: {} }), { calls });

    const result = await client.callTool({ name: "bango_count_companies", arguments: { has_website: true } });

    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("bango_export_companies_csv", () => {
  const job = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    status,
    row_count: 300,
    contact_detail_included: false,
    stopped_reason: status === "succeeded" ? "quota" : null,
    error_code: null,
    download_url: status === "succeeded" ? "https://api.example/v1/companies/profiles/exports/e/csv?expires=1&signature=x" : null,
    ...extra,
  });

  it("starts an export with the filters as strings and returns the download link", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    let polls = 0;
    const client = await connect(
      (url, init) => {
        if (init.method === "POST") return { status: 202, body: env("company_profile_export", job("pending")) };
        polls += 1;
        return { status: 200, body: env("company_profile_export", job(polls < 2 ? "running" : "succeeded")) };
      },
      { calls },
    );

    const result = await client.callTool({
      name: "bango_export_companies_csv",
      arguments: { prefecture: "大阪府", has_contact_form: true, max_rows: 500 },
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0].url.pathname).toBe("/v1/companies/profiles/exports");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      filters: { prefecture_code: "27", has_contact_form: "true" },
      max_rows: 500,
    });
    const out = result.structuredContent as Record<string, any>;
    expect(out.download_url).toContain("/csv?expires=");
    expect(out.rows).toBe(300);
    expect(out.hint).toContain("今月の社数枠に達した");
    expect(out.hint).toContain("もう一度書き出すと値まで入ります");
  });

  it("adds the per-field provenance columns to the link only when asked", async () => {
    const client = await connect((_url, init) =>
      init.method === "POST"
        ? { status: 202, body: env("company_profile_export", job("pending")) }
        : { status: 200, body: env("company_profile_export", job("succeeded")) },
    );
    const plain = await client.callTool({ name: "bango_export_companies_csv", arguments: { prefecture: "大阪府", max_rows: 10 } });
    const withProv = await client.callTool({
      name: "bango_export_companies_csv",
      arguments: { prefecture: "大阪府", max_rows: 10, include_contact_provenance: true },
    });
    const a = new URL((plain.structuredContent as any).download_url);
    const b = new URL((withProv.structuredContent as any).download_url);
    expect(a.searchParams.has("contact_provenance")).toBe(false);
    expect(b.searchParams.get("contact_provenance")).toBe("1");
    expect(b.searchParams.get("signature")).toBe("x");
    expect(b.searchParams.get("expires")).toBe("1");
    expect((withProv.structuredContent as any).contact_provenance_columns).toBe(true);
  });

  describe("official website URL corrected to one that opens", () => {
    const record = {
      original_url: "https://example.co.jp/",
      checked_at: "2026-12-26T04:40:00.000Z",
      basis: "corporate_number",
      basis_url: "https://www.example.co.jp/company",
    };
    const web = { url: "https://www.example.co.jp/", status: "verified", source: "common_crawl:CC-MAIN-2026-43", observed_at: "2026-10-01T00:00:00.000Z" };
    const base = { name: "株式会社例", post_code: null, address: null, industry: null };
    const corrected = { ...base, corporate_number: "1000000000001", web: { ...web, url_correction: record } };
    const untouched = { ...base, corporate_number: "1000000000002", web: { ...web, url: "https://example.jp/", url_correction: null } };
    const list = async (rows: unknown[], args: Record<string, unknown>) => {
      const client = await connect(() => ({ status: 200, body: { object: "list", data: rows, has_more: false, next_cursor: null } }));
      const res = await client.callTool({ name: "bango_list_companies", arguments: { prefecture: "大阪府", ...args } });
      expect(res.isError).toBeFalsy();
      return res.structuredContent as Record<string, any>;
    };

    it("returns the record next to the URL, and null for a URL that was not corrected", async () => {
      const out = await list([corrected, untouched], {});
      expect(out.companies[0].website).toMatchObject({ url: "https://www.example.co.jp/", observed_at: "2026-10-01", url_correction: record });
      expect(out.companies[1].website.url_correction).toBeNull();
      expect(out).not.toHaveProperty("url_correction_notice");
    });

    it("works with an API that does not have the field yet", async () => {
      const out = await list([{ ...base, corporate_number: "1000000000003", web }], {});
      expect(out.companies[0].website).not.toHaveProperty("url_correction");
      const cols = await list([{ ...base, corporate_number: "1000000000003", web }], { columns: ["website_url", "website_original_url"] });
      expect(cols.companies[0]).toEqual({ website_url: web.url, website_original_url: null });
    });

    it("can be listed as columns", async () => {
      const columns = [
        "website_url", "website_original_url", "website_correction_checked_at", "website_correction_basis", "website_correction_basis_url",
      ];
      const out = await list([corrected, untouched], { columns, format: "csv_only" });
      expect(out.csv.split("\r\n").slice(0, 3)).toEqual([
        "公式サイトURL,補正前の公式サイトURL,補正後のURLの確認日,補正の根拠,補正の根拠のページ",
        "https://www.example.co.jp/,https://example.co.jp/,2026-12-26,corporate_number,https://www.example.co.jp/company",
        "https://example.jp/,,,,",
      ]);
      expect(out).not.toHaveProperty("url_correction_notice");
    });

    it.each([
      ["columns without the record", { columns: ["name", "website_url"] }],
      ["the default CSV only", { format: "csv_only" }],
    ])("says which companies were corrected when the record is not in the answer: %s", async (_label, args) => {
      const out = await list([corrected, untouched], args);
      expect(out.url_correction_notice).toContain("1社");
      expect(out.url_correction_notice).toContain("1000000000001");
      expect(out.url_correction_notice).not.toContain("1000000000002");
      expect(await list([untouched], args)).not.toHaveProperty("url_correction_notice");
    });

    it("adds the four columns to the export link only when asked, and keeps the choice while it runs", async () => {
      const ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const running = await connect((_url, init) =>
        init.method === "POST"
          ? { status: 202, body: env("company_profile_export", job("pending")) }
          : { status: 200, body: env("company_profile_export", job("running")) },
      );
      const first = (
        await running.callTool({
          name: "bango_export_companies_csv",
          arguments: { prefecture: "大阪府", max_rows: 100000, include_url_correction: true },
        })
      ).structuredContent as Record<string, any>;
      expect(first.poll_arguments).toEqual({ export_id: ID, include_url_correction: true });

      const done = await connect(() => ({ status: 200, body: env("company_profile_export", job("succeeded")) }));
      const linkOf = async (args: Record<string, unknown>) => {
        const out = (await done.callTool({ name: "bango_export_companies_csv", arguments: args })).structuredContent as Record<string, any>;
        const q = new URL(out.download_url).searchParams;
        return { flag: out.url_correction_columns, correction: q.get("url_correction"), provenance: q.get("contact_provenance"), signature: q.get("signature") };
      };
      expect(await linkOf(first.poll_arguments)).toEqual({ flag: true, correction: "1", provenance: null, signature: "x" });
      expect(await linkOf({ export_id: ID })).toEqual({ flag: true, correction: "1", provenance: null, signature: "x" });
      expect(await linkOf({ export_id: ID, include_url_correction: false })).toEqual({ flag: false, correction: null, provenance: null, signature: "x" });
    });
  });

  it("returns the export id while it is still running, and resumes with only that id", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const running = await connect(
      (_url, init) =>
        init.method === "POST"
          ? { status: 202, body: env("company_profile_export", job("pending")) }
          : { status: 200, body: env("company_profile_export", job("running")) },
    );
    const first = await running.callTool({
      name: "bango_export_companies_csv",
      arguments: { prefecture: "大阪府", max_rows: 100000 },
    });
    expect((first.structuredContent as Record<string, any>).status).toBe("running");

    const done = await connect(() => ({ status: 200, body: env("company_profile_export", job("succeeded")) }), { calls });
    const second = await done.callTool({
      name: "bango_export_companies_csv",
      arguments: { export_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" },
    });
    expect((second.structuredContent as Record<string, any>).status).toBe("succeeded");
    expect(calls.every((c) => c.init.method === "GET")).toBe(true);
  });

  describe("keeps include_contact_provenance across a running export", () => {
    const ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const startRunning = (store: ExportProvenanceStore) =>
      connect(
        (_url, init) =>
          init.method === "POST"
            ? { status: 202, body: env("company_profile_export", job("pending")) }
            : { status: 200, body: env("company_profile_export", job("running")) },
        { exportProvenance: store },
      );
    const finished = (store: ExportProvenanceStore) =>
      connect(() => ({ status: 200, body: env("company_profile_export", job("succeeded")) }), { exportProvenance: store });
    const provenanceOf = (result: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>["callTool"]>>) => {
      const out = result.structuredContent as Record<string, any>;
      return { flag: out.contact_provenance_columns, param: new URL(out.download_url).searchParams.get("contact_provenance") };
    };

    it("asked on the first call, resumed with only export_id: the six columns stay", async () => {
      const store = new ExportProvenanceStore();
      const first = await (await startRunning(store)).callTool({
        name: "bango_export_companies_csv",
        arguments: { prefecture: "大阪府", max_rows: 100000, include_contact_provenance: true },
      });
      const running = first.structuredContent as Record<string, any>;
      expect(running.status).toBe("running");
      expect(running.contact_provenance_columns).toBe(true);
      expect(running.poll_arguments).toEqual({ export_id: ID, include_contact_provenance: true });

      const second = await (await finished(store)).callTool({ name: "bango_export_companies_csv", arguments: { export_id: ID } });
      expect(provenanceOf(second)).toEqual({ flag: true, param: "1" });
    });

    it("resumed after a restart with the returned poll_arguments: the six columns stay", async () => {
      const first = await (await startRunning(new ExportProvenanceStore())).callTool({
        name: "bango_export_companies_csv",
        arguments: { prefecture: "大阪府", max_rows: 100000, include_contact_provenance: true },
      });
      const poll = (first.structuredContent as Record<string, any>).poll_arguments;
      const second = await (await finished(new ExportProvenanceStore())).callTool({ name: "bango_export_companies_csv", arguments: poll });
      expect(provenanceOf(second)).toEqual({ flag: true, param: "1" });
    });

    it("not asked on the first call, resumed with only export_id: no extra columns (as before)", async () => {
      const store = new ExportProvenanceStore();
      const first = await (await startRunning(store)).callTool({
        name: "bango_export_companies_csv",
        arguments: { prefecture: "大阪府", max_rows: 100000 },
      });
      const running = first.structuredContent as Record<string, any>;
      expect(running.contact_provenance_columns).toBe(false);
      expect(running.poll_arguments).toEqual({ export_id: ID });

      const second = await (await finished(store)).callTool({ name: "bango_export_companies_csv", arguments: { export_id: ID } });
      expect(provenanceOf(second)).toEqual({ flag: false, param: null });
    });

    it("an explicit value on the resume call wins", async () => {
      const store = new ExportProvenanceStore();
      await (await startRunning(store)).callTool({
        name: "bango_export_companies_csv",
        arguments: { prefecture: "大阪府", max_rows: 100000, include_contact_provenance: true },
      });
      const off = await (await finished(store)).callTool({
        name: "bango_export_companies_csv",
        arguments: { export_id: ID, include_contact_provenance: false },
      });
      expect(provenanceOf(off)).toEqual({ flag: false, param: null });
    });

    it("forgets the oldest export ids beyond the limit", () => {
      const store = new ExportProvenanceStore(2);
      store.set("a", true);
      store.set("b", true);
      store.set("c", true);
      expect(store.get("a")).toBeUndefined();
      expect(store.get("b")).toBe(true);
      expect(store.get("c")).toBe(true);
    });
  });

  it("explains a quota failure and requires max_rows for a new export", async () => {
    const client = await connect((_url, init) =>
      init.method === "POST"
        ? { status: 202, body: env("company_profile_export", job("pending")) }
        : { status: 200, body: env("company_profile_export", job("failed", { error_code: "quota_exceeded", row_count: 0 })) },
    );

    const missing = await client.callTool({ name: "bango_export_companies_csv", arguments: { prefecture: "大阪府" } });
    const failed = await client.callTool({ name: "bango_export_companies_csv", arguments: { prefecture: "大阪府", max_rows: 10 } });

    expect(missing.isError).toBe(true);
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("今月の社数枠を使い切っている");
  });
});
