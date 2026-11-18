/**
 * Checks one Company's discovery chain against the spec and prints a report.
 *
 *   node examples/check-site.ts example.com
 *
 * The CLI does the same thing — `poppy-conformance site example.com` — so this file is here to show
 * the library being called directly, for tooling that wants the results rather than the report.
 *
 * Read-only: it GETs public metadata documents and nothing else, so it is safe to point at a
 * production domain. Exits non-zero when a MUST fails, which is what a CI step wants.
 */
import { checkSite, formatSiteReport, siteExitCode } from "../src/index.ts";

const site = process.argv[2];
if (site === undefined) throw new Error("usage: node examples/check-site.ts <domain>");

const results = await checkSite(site);
console.log(formatSiteReport(site, results));

process.exitCode = siteExitCode(results);
