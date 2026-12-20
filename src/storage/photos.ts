import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Config } from "../config.js";

// Fotos ficam num bucket privado (S3 na AWS; RustFS no Docker em desenvolvimento). A foto nunca passa pela API: ela devolve um link assinado
// (presigned URL) e o aparelho envia ou baixa direto do armazenamento.
//
// O link assinado e uma URL com assinatura (feita com a chave secreta) que vale por poucos minutos
// e so para aquela acao e aquele arquivo. Quem nao tem o link nao acessa nada.

export const URL_TTL_SECONDS = 10 * 60;

export interface PhotoStorage {
  uploadUrl(key: string, contentType: string, size: number): Promise<string>;
  downloadUrl(key: string): Promise<string>;
}

export function s3PhotoStorage(config: Config): PhotoStorage {
  // Assinar nao faz chamada de rede: so precisa do endereco que o aparelho vai usar e das chaves.
  const endpoint = config.S3_PUBLIC_ENDPOINT || config.S3_ENDPOINT || undefined;
  const client = new S3Client({
    region: config.S3_REGION,
    endpoint,
    // Fora da AWS: endereco no formato http://host/bucket/arquivo.
    forcePathStyle: Boolean(endpoint),
    // O SDK colocaria na URL um checksum do corpo (vazio na hora de assinar) e o envio da foto
    // falharia com BadDigest. So calculamos checksum quando a operacao exige.
    requestChecksumCalculation: "WHEN_REQUIRED",
    credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
  });

  return {
    // Content-Type e Content-Length entram na assinatura: o envio tem de ser exatamente desse tipo
    // e desse tamanho, senao o armazenamento recusa. E assim que o limite de tamanho vale de verdade.
    uploadUrl(key, contentType, size) {
      const command = new PutObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
        ContentType: contentType,
        ContentLength: size,
      });
      return getSignedUrl(client, command, { expiresIn: URL_TTL_SECONDS, signableHeaders: new Set(["content-type", "content-length"]) });
    },
    downloadUrl(key) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: key }), {
        expiresIn: URL_TTL_SECONDS,
      });
    },
  };
}

// So em desenvolvimento e testes: cria o bucket se ainda nao existir. Em producao o bucket e criado
// na AWS, com as permissoes certas, e a API nem tem permissao para criar.
export async function ensureBucket(config: Config): Promise<void> {
  const client = new S3Client({
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT || undefined,
    forcePathStyle: Boolean(config.S3_ENDPOINT),
    credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
  });
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.S3_BUCKET }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: config.S3_BUCKET }));
  } finally {
    client.destroy();
  }
}
