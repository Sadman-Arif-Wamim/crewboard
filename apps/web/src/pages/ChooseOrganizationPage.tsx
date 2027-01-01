import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { settingKeys, writeSetting } from '../browser-storage.ts';
import { AuthLayout } from '../components/AuthLayout.tsx';
import '../components/controls.css';
import { ChevronRightIcon } from '../components/icons.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { useSignOut } from '../components/use-sign-out.ts';
import { initialsOf, organizationTone, roleLabel } from '../organization.ts';
import { destinationOf } from '../redirect.ts';
import './SignInPage.css';

const signedIn = getRouteApi('/_signed-in');
const thisPage = getRouteApi('/_signed-in/choose-organization');

export function ChooseOrganizationPage() {
  const { me } = signedIn.useRouteContext();
  const search = thisPage.useSearch();
  const navigate = useNavigate();
  const signOut = useSignOut();
  const { organizations } = me;
  const belongsNowhere = organizations.length === 0;
  const title = belongsNowhere ? 'You’re not in an organization' : 'Choose an organization';

  return (
    <AuthLayout>
      <title>{`crewboard · ${title}`}</title>
      <div className="signin-step">
        <div>
          <StepHeading className="signin-title">{title}</StepHeading>
          <p className="signin-lead">
            Signed in as {me.user.display_name}.{' '}
            {belongsNowhere
              ? 'You left your last organization, or an admin removed you from it. Your account and passkeys still work. To join an organization, open an invite link from one of its admins.'
              : 'You can switch later from the sidebar.'}
          </p>
        </div>
        {belongsNowhere ? null : (
          <ul className="signin-organizations">
            {organizations.map((organization) => (
              <li key={organization.id}>
                <button
                  type="button"
                  className="signin-organization"
                  onClick={() => {
                    writeSetting(settingKeys.organization, organization.id);
                    void navigate({ href: destinationOf(search.redirect, window.location.origin) });
                  }}
                >
                  <span
                    className={`signin-organization-tile tone-${organizationTone(organizations, organization.id)}`}
                    aria-hidden="true"
                  >
                    {initialsOf(organization.name)}
                  </span>
                  <span className="signin-organization-text">
                    <span className="signin-organization-name">{organization.name}</span>
                    <span className="signin-organization-role">{roleLabel(organization.role)}</span>
                  </span>
                  <ChevronRightIcon />
                </button>
              </li>
            ))}
          </ul>
        )}
        {signOut.isError ? (
          <p className="signin-alert" role="alert">
            Couldn’t sign out. Try again.
          </p>
        ) : null}
        <p className="signin-switch">
          {belongsNowhere ? null : 'Not you? '}
          <button
            type="button"
            className="control-link"
            disabled={signOut.isPending}
            onClick={() => {
              signOut.mutate();
            }}
          >
            Sign out
          </button>
        </p>
      </div>
    </AuthLayout>
  );
}
