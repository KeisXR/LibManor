using UnityEngine;

namespace nadena.dev.modular_avatar.core
{
    public sealed class ModularAvatarMenuItem : MonoBehaviour
    {
        public enum Kind { SubMenu, Toggle }
        [System.Serializable] public class ControlSettings
        {
            public Kind type = Kind.Toggle;
        }
        public ControlSettings Control = new ControlSettings();
    }
}
