import { type JsonObject, jsonToLex } from '@atproto/lex';
import { cidForLex } from '@atproto/lex-cbor';

/**
 * The CID a PDS will give `record` when it is written to `collection`.
 *
 * Records name each other by strong ref (AT-URI plus CID), and a batch of
 * writes committed in one applyWrites call has no chance to read back a CID
 * before writing the record that names it, so the CID is computed here. The
 * record goes through JSON first, exactly as it is sent, which drops undefined
 * fields and leaves blob refs in the form jsonToLex expects. Like the PDS, a
 * record without a $type takes the collection's.
 */
export async function recordCid(
  collection: string,
  record: unknown,
): Promise<string> {
  const json = JSON.parse(JSON.stringify(record)) as JsonObject;
  const typed =
    json.$type === undefined ? { ...json, $type: collection } : json;
  return (await cidForLex(jsonToLex(typed))).toString();
}
