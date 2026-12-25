// Loaded before the engine: the system lets this process open no port, as it does with port 80 for most
// users.
import { Server } from 'node:net'

Server.prototype.listen = function (this: Server) {
  process.nextTick(() => this.emit('error', Object.assign(new Error('listen EACCES'), { code: 'EACCES' })))
  return this
}
