import { notFound } from 'next/navigation';
import { isValidUploadToken } from '@/lib/business/kv';
import UploadForm from '../../components/UploadForm';

export default async function UploadPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  if (!isValidUploadToken(token)) {
    notFound();
  }
  return <UploadForm token={token} />;
}
