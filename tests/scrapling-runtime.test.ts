import { describe,it,expect,vi,afterEach } from 'vitest';
import { scraplingCommand,scraplingEnabled } from '../electron/scraper/scraplingRuntime';
afterEach(()=>vi.unstubAllEnvs());
describe('shared Scrapling runtime',()=>{
 it('supports a bundled executable independently of working directory and Python PATH',()=>{
  vi.stubEnv('SCRAPLING_BINARY','C:\\app\\resources\\scrapling-runtime\\scrapling-fetch.exe');
  vi.stubEnv('SCRAPLING_ENABLED','');
  expect(scraplingCommand().args).toEqual([]);expect(scraplingEnabled()).toBe(true);
 });
 it('keeps configured source Python and the explicit test/development opt-out',()=>{
  vi.stubEnv('SCRAPLING_BINARY','');vi.stubEnv('SCRAPLING_PYTHON','test-python');vi.stubEnv('SCRAPLING_ENABLED','0');
  expect(scraplingCommand(undefined).binary).toBe('test-python');expect(scraplingEnabled()).toBe(false);
 });
});
