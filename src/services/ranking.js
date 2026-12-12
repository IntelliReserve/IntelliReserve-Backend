// Pure scoring helpers. Keeps the original 50/30/20 weighting (capacity/proximity/utilization).
const coordinates = { A:[0,0], B:[0,1], C:[1,0], D:[1,1] };
function location(room) {
  const match = /^([A-D])-(\d{3,})(?:-B\d+)?$/.exec(room.name || "");
  const number = match ? Number(match[2]) : null;
  return {wing:room.wing || match?.[1], floor:room.floor ?? (number === null ? null : Math.floor(number/100)), number:number === null ? null : number%100};
}
function proximity(a,b) {
  const x=location(a), y=location(b), p=coordinates[x.wing], q=coordinates[y.wing];
  const wing=p&&q ? Math.abs(p[0]-q[0])+Math.abs(p[1]-q[1]) : 2;
  const floor=Number.isFinite(x.floor)&&Number.isFinite(y.floor) ? Math.abs(x.floor-y.floor) : 2;
  const room=x.number!==null&&y.number!==null ? Math.abs(x.number-y.number) : 2;
  const block=a.block&&b.block&&a.block===b.block ? 0 : 15;
  return 1/(1+3*wing+5*floor+room+block);
}
function rankRooms(origin,candidates,conflictSet,counts) {
  if(!origin || !Number.isFinite(origin.capacity) || origin.capacity<=0) return [];
  return candidates.filter(r=>r.isActive && String(r._id)!==String(origin._id) && !conflictSet.has(String(r._id)) && r.capacity>=origin.capacity)
    .map(hall=>{
      const capacityScore=1-Math.min((hall.capacity-origin.capacity)/origin.capacity,1);
      const proximityScore=proximity(origin,hall);
      const utilizationScore=1/(1+(counts.get(String(hall._id))||0));
      return {hall,score:.5*capacityScore+.3*proximityScore+.2*utilizationScore,metrics:{capacityScore,proximityScore,utilizationScore}};
    }).sort((a,b)=>b.score-a.score || a.hall.name.localeCompare(b.hall.name) || String(a.hall._id).localeCompare(String(b.hall._id))).slice(0,3);
}
module.exports={rankRooms,proximity};
