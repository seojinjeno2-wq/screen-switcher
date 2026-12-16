const $ = (id) => document.getElementById(id);
const showPw = () => ($('pwBox').hidden = $('role').value === 'guest');
window.desktop.setupInfo().then((info) => {
  $('server').value = info.server;
  $('role').value = info.role;
  $('notice').textContent = info.notice;
  if (info.hasPassword) $('password').placeholder = '바꾸지 않으려면 비워 두세요';
  showPw();
});
$('role').onchange = showPw;
$('form').onsubmit = async (e) => {
  e.preventDefault();
  const error = await window.desktop.save({ server: $('server').value, role: $('role').value, password: $('password').value });
  if (error) $('notice').textContent = error;
};
