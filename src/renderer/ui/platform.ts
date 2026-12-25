import { platformClass, cave } from '../bridge.ts';
import { t } from '../../shared/i18n/index.ts';

const os = platformClass === 'mac' ? 'mac' : cave.platform === 'win32' ? 'win' : 'linux';
/** What this system calls its file manager and its trash. */
export const osNames = () => ({ files: t(`os_files_${os}`), trash: t(`os_trash_${os}`) });
