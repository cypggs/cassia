# Native web search

Set CASSIA_WEB_SEARCH=1 on the agent runtime to register web_search for new Pi processes.
Unset it or set it to 0 and restart drained sessions to disable. The old image works without data migrations.
Both E2B builds install the provider bundle beside run.mjs. For an offline deployment build the bundle before shipping the image.

    cd agent-runtime/search
    out=$(mktemp -d)
    sh build.sh "$out"
    cp run.mjs search.test.mjs "$out"
    node --test "$out/search.test.mjs"

Pi sees only a query. Public keywords leave the sandbox for Keenable and, on failure or no usable hits, Exa.
No key is required. No model credential, user config, browser state or page reader is passed to the worker.
This is not a DLP filter. Do not search private data. Snippets are untrusted.
Provider availability and public quotas vary. Neither a search result nor a tool success proves a citation.

To verify staging, run node scripts/evolution/evaluation/web-search.mjs off on the baseline
then use on after enabling. These arguments label runs, they do not switch runtime flags.
Each invocation creates four real side sessions. Verify search steps, facts and links separately.
Inspect sandbox image IDs alongside the Insights controller version.

web_fetch reads public HTTPS HTML and plain text, checks every redirect, pins the validated IPv4 address and
caps the decompressed response at 2 MB. It returns up to 12,000 characters. A desktop using fake DNS can
explicitly set CASSIA_SEARCH_TUN=1 for the exact documentation domains in read.mjs. This override is off by default.
Test the parser in a disposable build by copying read.mjs and the tests next to parser.mjs.
