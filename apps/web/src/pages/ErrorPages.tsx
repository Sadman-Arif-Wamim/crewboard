import { Link } from '@tanstack/react-router';
import { AuthLayout } from '../components/AuthLayout.tsx';
import '../components/controls.css';
import './SignInPage.css';

export function NotFoundPage() {
  return (
    <AuthLayout>
      <title>crewboard · Page not found</title>
      <div className="signin-step">
        <h1 className="signin-title">Page not found</h1>
        <p className="signin-lead">There is nothing at this address.</p>
        <Link to="/board" className="control-primary">
          Go to the board
        </Link>
      </div>
    </AuthLayout>
  );
}

export function ErrorPage() {
  return (
    <AuthLayout>
      <title>crewboard · Something went wrong</title>
      <div className="signin-step">
        <h1 className="signin-title">Something went wrong</h1>
        <p className="signin-lead">
          The board couldn’t load. Check your connection, then try again.
        </p>
        <button
          type="button"
          className="control-primary"
          onClick={() => {
            window.location.reload();
          }}
        >
          Try again
        </button>
      </div>
    </AuthLayout>
  );
}
