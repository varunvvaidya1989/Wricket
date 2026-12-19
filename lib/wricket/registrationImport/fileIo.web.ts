import { getDocumentAsync } from 'expo-document-picker';

import { XLSX_MIME } from './fileName';
import type { PickedFile } from './fileIo';
import { ImportFileError, MAX_IMPORT_BYTES } from './types';

export async function pickImportFile(): Promise<PickedFile | null> {
  const result = await getDocumentAsync({ type: '*/*', multiple: false, base64: false });
  const file = result.canceled ? undefined : result.assets[0].file;
  if (!file) return null;
  if (file.size > MAX_IMPORT_BYTES) throw new ImportFileError('Choose a file smaller than 2 MB.');
  return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export async function saveWorkbook(bytes: Uint8Array, fileName: string): Promise<void> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: XLSX_MIME }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoking at once can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
