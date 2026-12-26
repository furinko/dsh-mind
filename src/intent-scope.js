/**
 * 目录、续接与工单详情共用宿主身份。只凭活跃绑定认领席位和项目，
 * cwd 只能定位项目，不能授予任务读取权限。
 */
export function intentReadScope(db, { callerSessionId, callerIsLead, projectHint = null } = {}) {
  // bindSeat 原样保存宿主 id，只用 trim 判空，匹配时保留原值。
  const id = typeof callerSessionId === 'string' && callerSessionId.trim() ? callerSessionId : null;
  const seats = id ? db.prepare(`
    SELECT s.seat_id, s.project_id, p.owner_seat_id = s.seat_id AS owns
    FROM b_seats s LEFT JOIN b_projects p ON p.project_id = s.project_id
    WHERE s.session_id = ? AND s.state = 'active'
    ORDER BY (s.project_id = ?) DESC, s.project_id, s.seat_id
  `).all(id, projectHint) : [];
  const seatIds = new Set(seats.map((s) => s.seat_id));
  const owned = new Set(seats.filter((s) => s.owns).map((s) => s.project_id));
  const lead = callerIsLead === true;
  return {
    currentProject: seats[0]?.project_id ?? projectHint,
    seatIds: [...seatIds],
    projectIds: [...new Set(seats.map((s) => s.project_id))],
    canReadProject: (projectId) => lead || owned.has(projectId),
    role(row) {
      if (lead) return 'lead';
      if (seatIds.has(row.seat_id)) return 'seat';
      return owned.has(row.project_id) ? 'owner' : null;
    },
  };
}
