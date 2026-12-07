import { redirect } from 'next/navigation';
import { loadProfile, workspaceSession } from '@/lib/session';
import { Onboarding } from '@/components/onboarding';
import { WorkspaceError } from '@/components/workspace-error';
import { googleNickname } from '@/lib/auth/nickname';

export default async function OnboardingPage() {
  const { db, uid } = await workspaceSession();
  const { data, error } = await loadProfile(db,uid);
  if (error) return <WorkspaceError/>;
  if (data?.onboarding_completed) redirect('/');
  const { data: auth } = await db.auth.getUser();
  return <Onboarding initialNickname={auth.user?.id === uid ? googleNickname(auth.user) : ''}/>;
}
