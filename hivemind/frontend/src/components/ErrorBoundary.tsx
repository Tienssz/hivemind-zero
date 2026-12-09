import React from 'react';
import { reportIncident } from '../lib/incidents';
import { clearPortalSnapshot } from '../lib/store';

type State = { failed: boolean; incident: string };
export class ErrorBoundary extends React.Component<React.PropsWithChildren, State> {
  state: State = { failed: false, incident: '' };
  private mounted = false;
  static getDerivedStateFromError(): Pick<State,'failed'> { return {failed:true}; }
  componentDidMount() { this.mounted = true; }
  componentWillUnmount() { this.mounted = false; }
  componentDidCatch(error: Error) {
    void reportIncident('render_crash',error).then(incident => {
      if (incident && this.mounted) this.setState({incident});
    });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="min-h-screen grid place-items-center px-5 bg-[#090A0D] text-[#F4F6F9]">
        <section className="max-w-md rounded-2xl border border-white/[0.07] bg-[#101217] p-6">
          <h1 className="text-xl font-semibold">The portal couldn’t load</h1>
          <p className="mt-2 text-sm text-[#9097A6]">Reload to try again.</p>
          <p role="status" className="mt-2 text-sm text-[#9097A6]">{this.state.incident && 'Ref: '+this.state.incident}</p>
          <button type="button" className="mt-4 rounded-lg bg-[#161921] px-4 py-2 text-sm"
            onClick={() => { clearPortalSnapshot(); location.reload(); }}>Reload portal</button>
        </section>
      </main>
    );
  }
}
