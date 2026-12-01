import fs from "node:fs"
import path from "node:path"

export function stubNpm(bin: string, published: string) {
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh
case "$1 $2" in
  'view @example/tool@1.0.0')
    echo '{"version":"1.0.0","scripts":{"preinstall":"echo before"},"dependencies":{"existing":"1.0.0"},"bin":{"tool":"old.js"}}'
    ;;
  'view @example/tool@1.1.0')
    echo '{"version":"1.1.0","scripts":{"preinstall":"echo before","postinstall":"echo setup"},"dependencies":{"existing":"2.0.0"},"optionalDependencies":{"example-transport":"1.0.0"},"bin":{"tool":"dist/server.js"}}'
    ;;
  'view '*)
    echo '{"dist-tags":{"latest":"1.1.0"},"time":{"1.1.0":"${published}"}}'
    ;;
  'diff --diff=@example/tool@1.0.0')
    test "$3" = "--diff=@example/tool@1.1.0" && test "$4" = "--ignore-scripts" || exit 1
    test -z "$TBX_TEST_FAIL_NPM_DIFF" || exit 1
    case "$6" in
      --diff-name-only) printf '%s\\n' package.json dist/server.js ;;
      --no-diff-name-only)
        test "$7" = "--" && test "$8" = "[p]ackage.json" || exit 1
        cat <<'PATCH'
diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1 +1 @@
-{"version":"1.0.0","scripts":{"preinstall":"echo before"},"dependencies":{"existing":"1.0.0"},"bin":{"tool":"old.js"}}
+{"version":"1.1.0","scripts":{"preinstall":"echo before","postinstall":"echo setup"},"dependencies":{"existing":"2.0.0"},"optionalDependencies":{"example-transport":"1.0.0"},"bin":{"tool":"dist/server.js"}}
PATCH
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
}
