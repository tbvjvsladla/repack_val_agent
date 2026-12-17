import { channel } from 'node:diagnostics_channel'

const attempts = channel('codebase-analysis.dlopen')
process.dlopen = function blocked(_module, filename) {
  attempts.publish({ filename })
  throw new Error('Native addons are disabled')
}
