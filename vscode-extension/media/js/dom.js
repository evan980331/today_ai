// Small DOM helper. All user/Core data is written with textContent (never
// innerHTML), so task titles, diffs and memory text cannot inject markup.
export function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'className') node.className = value;
        else if (key === 'textContent') node.textContent = String(value);
        else if (key === 'value') node.value = value;
        else if (key === 'checked') node.checked = !!value;
        else if (key === 'disabled') node.disabled = !!value;
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, String(value));
    }
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
        if (child === null || child === undefined || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
}

export function section(title, children) {
    return h('div', { className: 'section' }, [
        title ? h('div', { className: 'section-title', textContent: title }) : null,
        ...children
    ]);
}

export function card(children, { selected = false, clickable = false, onClick = null } = {}) {
    return h('div', {
        className: `card${selected ? ' selected' : ''}${clickable ? ' clickable' : ''}`,
        onclick: onClick || undefined
    }, children);
}

export function button(label, onClick, { kind = 'secondary', small = false, disabled = false, title = null } = {}) {
    return h('button', {
        className: `${kind}${small ? ' small' : ''}`,
        textContent: label,
        disabled,
        title: title || undefined,
        onclick: onClick
    });
}

export function empty(message) {
    return h('div', { className: 'empty', textContent: message });
}
