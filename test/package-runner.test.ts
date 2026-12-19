import test from "node:test";
import assert from "node:assert/strict";
import { isStructuredCommandMatch } from "../src/command.js";
test("finish lines follow executable package runners and their call scripts", () => {
  const patterns = ["npm publish", "git push"];
  for (const command of ["npx --yes npm@11 publish", "npx --package npm -- npm publish", "npm exec -- npm publish", "npm --silent exec -- npm publish", "npm x --package=npm -- npm publish", 'npx -c "git push"', 'npx --call="git push"', 'npm exec --call "git push"', "bunx --bun npm@11 publish", "pnpm --silent dlx npm@11 publish", "yarn dlx npm@11 publish", "npx -p npm -c 'npm publish'", 'npx -c \"echo safe && git push\"']) {
    assert.equal(isStructuredCommandMatch(command, patterns), true, command);
  }
  for (const command of ['echo "npx npm publish"', "npx npm@11 --version", "npx npm@11 publish --dry-run", 'npx -c \"echo git push\"', "npm run publish", "npx --package npm echo 'npm publish'"]) {
    assert.equal(isStructuredCommandMatch(command, patterns), false, command);
  }
});
