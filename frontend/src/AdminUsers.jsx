import { useEffect, useState } from "react";
import { getAdminUsers, updateAdminRole, updateAdminStatus } from "./api";
import { pluralize } from "./pluralize.js";

export default function AdminUsers() {
  const [data, setData] = useState({ users: [], total: 0 });
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    try {
      setData(await getAdminUsers());
    } catch (e) {
      setMessage(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function update(id, fn, ...args) {
    try {
      await fn(id, ...args);
      await load();
    } catch (e) {
      setMessage(e.message);
      await load();
    }
  }

  return (
    <section className="page-state admin-users">
      <h1>User management</h1>
      {message && <p role="alert">{message}</p>}
      {loading ? <p role="status">Loading users…</p> : data.users.length === 0 ? <p>No users found.</p> : (
        <div className="admin-users-table-wrap">
          <table className="admin-users-table">
            <thead>
              <tr><th scope="col">User</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Actions</th></tr>
            </thead>
            <tbody>
              {data.users.map(u => (
                <tr key={u.id}>
                  <td className="admin-users-identity" data-label="User">
                    <strong>{u.name}</strong>
                    <span>{u.email}</span>
                  </td>
                  <td data-label="Role">
                    <select aria-label={`Role for ${u.email}`} value={u.role} onChange={e => update(u.id, updateAdminRole, e.target.value)}>
                      <option>customer</option>
                      <option>farmer</option>
                      <option>admin</option>
                      <option>delivery_partner</option>
                    </select>
                  </td>
                  <td data-label="Status">{u.status}</td>
                  <td data-label="Actions">
                    <button type="button" onClick={() => update(u.id, updateAdminStatus, u.status === "active" ? "suspended" : "active")}>
                      {u.status === "active" ? "Suspend" : "Reactivate"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p>{pluralize(data.total, "user")}</p>
    </section>
  );
}
