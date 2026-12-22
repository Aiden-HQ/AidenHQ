// One service on the Connections page: its mark, name, one line, and its actions. Its name opens what there is to open.
import { Logo } from "./Logo";

export function ServiceRow({ name, logo, sub, onOpen, href, children }: { name: string; logo?: string; sub?: React.ReactNode; onOpen?: () => void; href?: string; children?: React.ReactNode }) {
  return (
    <li className="svc">
      <Logo name={name} logo={logo} />
      <span className="svc-text">
        {href ? <a className="conn-name" href={href}>{name}</a> : onOpen ? <button type="button" className="conn-name" onClick={onOpen}>{name}</button> : <b>{name}</b>}
        {sub && <span className="svc-sub">{sub}</span>}
      </span>
      {children && <span className="svc-acts">{children}</span>}
    </li>
  );
}
