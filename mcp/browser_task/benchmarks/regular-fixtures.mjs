// Keep all state page-local so retries and concurrent profiles start independently.
export function regularPages(htmlPage) {
  return {
    '/regular/rail': htmlPage('改签公告', `
      <h1>今日列车动态</h1>
      <ul>
        <li>K709 南港 12:00 A1 已取消</li>
        <li>K712 南港 14:35 原站台 <del>A4</del> 改至 <ins>B6</ins> 正常开行</li>
        <li>K715 北港 15:20 C3 正常开行</li>
      </ul>`),

    '/regular/stock': htmlPage('仓库盘点', `
      <h1>仓库盘点</h1>
      <table>
        <thead><tr><th>SKU</th><th>库存</th><th>预留</th><th>安全库存</th></tr></thead>
        <tbody>
          <tr><td>WH-A7</td><td>52</td><td>25</td><td>40</td></tr>
          <tr><td>WH-B3</td><td>70</td><td>10</td><td>60</td></tr>
          <tr><td>WH-C1</td><td>88</td><td>20</td><td>30</td></tr>
          <tr><td>WH-D2</td><td>36</td><td>8</td><td>45</td></tr>
        </tbody>
      </table>`),

    '/regular/water': htmlPage('水质监测', `
      <h1>浊度告警线 5.0 NTU</h1>
      <water-panel></water-panel>`, `
      customElements.define('water-panel', class extends HTMLElement {
        constructor() {
          super();
          this.attachShadow({ mode: 'open' }).innerHTML =
            '<p>渠南-2：4.9 NTU</p><p>渠北-7：6.8 NTU</p><p>渠西-3：5.0 NTU</p>';
        }
      });`),

    '/regular/library': htmlPage('模拟借阅', `
      <h1>在借图书</h1>
      <p>山川志 到期日 <time>2027-05-09</time> <button data-book="12">续借</button></p>
      <p>潮汐图谱 到期日 <time>2027-05-01</time> <button data-book="87">续借</button></p>
      <output></output>`, `
      for (const button of document.querySelectorAll('[data-book]')) {
        button.onclick = () => {
          button.disabled = true;
          button.parentElement.querySelector('time').textContent =
            button.dataset.book === '87' ? '2027-05-15' : '2027-05-23';
          document.querySelector('output').textContent = '续借成功 LIB-' + button.dataset.book;
        };
      }`),

    '/regular/invoice': htmlPage('费用分摊', `
      <h1>活动费用 372 元</h1>
      <label><input type="radio" name="split" checked>个人承担</label>
      <label><input type="radio" name="split" id="equal">均摊</label>
      <label>人数<input type="number" min="1" required></label>
      <button>计算预览</button>
      <output></output>`, `
      document.querySelector('button').onclick = () => {
        const input = document.querySelector('[type=number]');
        const equal = document.querySelector('#equal').checked;
        if (equal && !input.reportValidity()) return;
        document.querySelector('output').textContent = equal
          ? '每人 ' + (372 / input.valueAsNumber) + ' 元' : '个人承担 372 元';
      };`),

    '/regular/booking': htmlPage('模拟预约', `
      <h1>预约时段</h1>
      <label>时段<select><option>上午</option><option>下午</option></select></label>
      <button>确认</button>
      <output></output>`, `
      const slot = document.querySelector('select');
      const confirmButton = document.querySelector('button');
      const statusText = document.querySelector('output');
      confirmButton.onclick = () => {
        slot.disabled = confirmButton.disabled = true;
        statusText.textContent = '正在核验余量';
        setTimeout(() => {
          if (slot.value === '上午') {
            statusText.textContent = '该时段已满，请重新选择';
            slot.disabled = confirmButton.disabled = false;
          } else {
            statusText.textContent = '预约成功 PM-492';
          }
        }, 450);
      };`),
  };
}
