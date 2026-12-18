import { restoreVersion } from './version-utils.ts';

if (restoreVersion()) {
	console.log('[version] restored base version after build');
}
else {
	console.log('[version] no backup to restore');
}
