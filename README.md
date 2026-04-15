# xtrac-plugin-form-submit

Registers a public /__submit__ HTTP endpoint for workspace-hosted HTML forms. Saves submissions to _submissions/ and notifies the agent. Supports public and authenticated modes.

Plugin id: `xtrac-form-submit` · version: `1.0.0`

## Install (via OpenClaw gateway)

```json
{
  "plugins": {
    "install": [
      { "source": "npm", "spec": "github:Anilsworld/xtrac-plugin-form-submit#v1.0.0" }
    ]
  }
}
```

Or pin by commit SHA for reproducible installs:

```json
{ "source": "npm", "spec": "github:Anilsworld/xtrac-plugin-form-submit#<sha>" }
```

## Origin

Relocated from `xTrac-AI/extensions/xtrac-form-submit/` as part of Track 3 (zero fork-core dependencies, upstream-primitive-only).
