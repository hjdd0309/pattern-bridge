import { buildReport } from "../guardian/report.js";

// Run by the dashboard (main.cjs) in the project's Node. Prints one JSON line.
// The report carries numbers, times and category names only: no URLs, titles
// or file paths.

const queryType = process.argv[2];

switch (queryType) {
  case "report":
    process.stdout.write(`\n${JSON.stringify(buildReport())}\n`);
    break;
  default:
    console.error(`unknown query: ${queryType}`);
    process.exit(1);
}
