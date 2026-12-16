const $ = (id) => document.getElementById(id);
window.desktop.setupInfo().then((info) => {
  $('server').value = info.server;
  $('notice').textContent = info.notice;
  if (info.hasPassword) $('password').placeholder = '바꾸지 않으려면 비워 두세요';
});
$('form').onsubmit = async (e) => {
  e.preventDefault();
  const error = await window.desktop.save({ server: $('server').value, password: $('password').value });
  if (error) $('notice').textContent = error;
};
