// SPDX-License-Identifier: MPL-2.0
import { generateKeyPairSync } from 'node:crypto'

/** Ephemeral test keys only; never contacts Google or writes a credential file. */
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
export const googleServiceAccountFixture = {
  publicKey,
  json: JSON.stringify({
    type: 'service_account', project_id: 'hbs-test', private_key_id: 'fixture-key',
    client_email: 'runner@hbs-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
}
