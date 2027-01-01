#!/bin/sh
# Build only the two public search providers. No npm or package discovery at session startup.
set -eu
dest=$(cd "$1" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
npm pack --ignore-scripts --silent pi-web-access@0.49.0
echo '9224c029e3c8070a86f210c33a3d43e7e3052a1b4149860134adb8710397aff1  pi-web-access-0.49.0.tgz' | (if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi)
tar xzf pi-web-access-0.49.0.tgz
npm install --no-audit --no-fund --ignore-scripts --no-save esbuild@0.28.1 p-limit@6.2.0 yocto-queue@1.2.2 htmlparser2@10.0.0
echo 'export {searchWithKeenable as keenable} from "./package/keenable.ts"; export {searchWithExa as exa} from "./package/exa.ts"' |
 node_modules/.bin/esbuild --bundle --platform=node --format=esm --outfile="$dest/providers.mjs"
echo 'export {validateRemoteUrl} from "./package/ssrf-protection.ts"; export {Parser} from "htmlparser2"' |
 node_modules/.bin/esbuild --bundle --platform=node --format=esm --outfile="$dest/parser.mjs"
cat package/LICENSE node_modules/htmlparser2/LICENSE node_modules/dom*/LICENSE node_modules/entities/LICENSE node_modules/p-limit/license node_modules/yocto-queue/license > "$dest/NOTICE"
