/**
 * Tiny async mutex — serialize BotGuard / SABR work across music bots so
 * concurrent PoToken mints don't trip YouTube APF:Failed on one cookie.
 */
class AsyncMutex {
  constructor() {
    this._chain = Promise.resolve();
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  runExclusive(fn) {
    const run = this._chain.then(() => fn());
    this._chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

const botGuardMutex = new AsyncMutex();
const sabrStartMutex = new AsyncMutex();

module.exports = { AsyncMutex, botGuardMutex, sabrStartMutex };
