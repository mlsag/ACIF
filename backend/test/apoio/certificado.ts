// Certificado autoassinado gerado na hora, para testar TLS sem versionar chave privada nem depender
// do openssl (ausente no node:26-slim). DER mínimo (X.509 v1, Ed25519), só para os testes.
import { generateKeyPairSync, sign } from 'node:crypto';

const der = (tag: number, ...partes: Buffer[]): Buffer => {
  const corpo = Buffer.concat(partes);
  const n = corpo.length;
  const tamanho = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...tamanho]), corpo]);
};
const seq = (...partes: Buffer[]) => der(0x30, ...partes);

export function certificadoAutoassinado(): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const algoritmo = seq(Buffer.from('06032b6570', 'hex'));
  const nome = seq(
    der(0x31, seq(Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from('localhost')))),
  );
  const validade = seq(
    der(0x17, Buffer.from('200101000000Z')),
    der(0x17, Buffer.from('490101000000Z')),
  );
  const tbs = seq(
    der(0x02, Buffer.from([1])),
    algoritmo,
    nome,
    validade,
    nome,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const cert = seq(tbs, algoritmo, der(0x03, Buffer.from([0]), sign(null, tbs, privateKey)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
  };
}
