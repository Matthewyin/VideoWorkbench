// 阶段和批次仍用于校验当前任务，不再单独决定切新。缺测时保留原来的边界降级。
export function changedFilm(previous,scope,signal={}) {
  if (!previous || previous===scope) return false;
  const a=JSON.parse(previous), b=JSON.parse(scope);
  if (a.slice(0,3).every((x,i)=>x===b[i]) && b.slice(3).every(x=>x==null) && (a[3]??a[0])===b[0]) return false;
  return !a[0] || a[0]!==b[0] || (a[3]??a[0])!==(b[3]??b[0]) ||
    !Number.isFinite(signal.rounds) || !Number.isFinite(signal.context) || signal.partial===true;
}

export function exception(task,jobs,previous) {
  const {role,images=0,blind=false,parallel=false}=task;
  if (!Number.isInteger(images) || images<0 || images>10 || (images && role!=="审美") ||
      typeof blind!=="boolean" || typeof parallel!=="boolean" ||
      (blind && !["审核","审美"].includes(role)) ||
      (parallel && (!task.independentScope || !/^[\p{L}\d_-]{1,60}$/u.test(task.independentScope) ||
        !["文档","文字审核","接触表","本地计算"].includes(task.resource))))
    throw Object.assign(Error("请核对盲审、独立范围与读图额度"),{dispatchStatus:400});
  if (blind) return "独立盲审";
  if (parallel) return "独立并行";
  if (previous && images) {
    const same=jobs.filter(j=>j.session===previous.session);
    if (same.some(j=>!Number.isInteger(j.images)) || same.reduce((n,j)=>n+j.images,0)+images>10) return "读图额度不足";
  }
  return null;
}
