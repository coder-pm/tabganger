// Loaded before the command: this Node.js says that it has the version in TEST_NODE_VERSION.
Object.defineProperty(process, 'versions', { value: { ...process.versions, node: process.env.TEST_NODE_VERSION } })
