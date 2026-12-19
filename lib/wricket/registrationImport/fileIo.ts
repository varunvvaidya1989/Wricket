import { getDocumentAsync } from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import { XLSX_MIME } from './fileName';
import { ImportFileError, MAX_IMPORT_BYTES } from './types';

export interface PickedFile { name: string; bytes: Uint8Array }

export async function pickImportFile(): Promise<PickedFile | null> {
  // Chat apps often mislabel spreadsheets, so the reader checks the content instead of the type.
  const result = await getDocumentAsync({ type: '*/*', copyToCacheDirectory: true, multiple: false });
  if (result.canceled) return null;
  const file = new File(result.assets[0].uri);
  try {
    if (file.size > MAX_IMPORT_BYTES) throw new ImportFileError('Choose a file smaller than 2 MB.');
    return { name: result.assets[0].name, bytes: await file.bytes() };
  } finally {
    // This cached copy holds players' contact details.
    try { file.delete(); } catch { /* The system clears the cache later. */ }
  }
}

export async function saveWorkbook(bytes: Uint8Array, fileName: string): Promise<void> {
  if (!await Sharing.isAvailableAsync()) throw new Error('Saving files is unavailable on this device.');
  const file = new File(Paths.cache, fileName);
  file.create({ overwrite: true });
  file.write(bytes);
  await Sharing.shareAsync(file.uri, { mimeType: XLSX_MIME, UTI: 'org.openxmlformats.spreadsheetml.sheet', dialogTitle: 'Save the player template' });
}
